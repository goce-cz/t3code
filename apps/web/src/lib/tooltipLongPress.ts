/**
 * Touch and hold shows a tooltip, which hover cannot do on a phone. One press and at most one
 * touch-opened tooltip exist at a time, so document listeners live only while either does.
 */

const LONG_PRESS_MS = 500;
const MOVE_TOLERANCE_PX = 8;
const SHOWN_AFTER_RELEASE_MS = 5000;
// The click that ends a long press follows its pointerup at once; this only bounds a missing one.
const CLICK_AFTER_RELEASE_MS = 600;

// Inline, so it outranks class rules such as the file chips' `user-select: text`.
const PRESS_STYLES = ["-webkit-touch-callout", "-webkit-user-select", "user-select"] as const;

export interface LongPressTooltip {
  open(): void;
  close(): void;
}

let active: { readonly event: PointerEvent; readonly end: (keepShown: boolean) => void } | null =
  null;
let closeShown: (() => void) | null = null;

/** Starts a long press on a touch `pointerdown`; an enclosing trigger's handler then sees it claimed. */
export function startTooltipLongPress(
  event: PointerEvent,
  trigger: HTMLElement,
  tooltip: LongPressTooltip,
): void {
  if (event.pointerType !== "touch" || !event.isPrimary || active?.event === event) return;
  // A link's own long press (preview, copy link) stays the browser's.
  if (trigger.closest("a[href]")) return;
  // A new primary touch means any earlier press is over, even if its release went unseen.
  active?.end(false);
  const doc = trigger.ownerDocument;
  const { pointerId, clientX: startX, clientY: startY } = event;
  const savedStyles = PRESS_STYLES.map(
    (name) => [name, trigger.style.getPropertyValue(name)] as const,
  );
  for (const name of PRESS_STYLES) trigger.style.setProperty(name, "none");

  let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => fire(), LONG_PRESS_MS);
  let fired = false;
  let releaseClick: ((afterRelease: boolean) => void) | null = null;
  let pendingMenu: Event | null = null;

  const stopTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const fire = () => {
    stopTimer();
    if (fired || active !== press || !trigger.isConnected) return;
    fired = true;
    // Before the popup opens, so this runs ahead of the popup's own outside-press listener.
    releaseClick = suppressClickOn(trigger);
    tooltip.open();
    showUntilNextTouch(doc, tooltip);
  };
  const end = (keepShown: boolean) => {
    if (active !== press) return;
    active = null;
    stopTimer();
    listen(false);
    for (const [name, value] of savedStyles) {
      if (value) trigger.style.setProperty(name, value);
      else trigger.style.removeProperty(name);
    }
    releaseClick?.(keepShown);
    if (!fired) return;
    if (keepShown) closeShownAfter(SHOWN_AFTER_RELEASE_MS);
    else closeShown?.();
  };
  const ownPointer = (pointer: PointerEvent) => pointer.pointerId === pointerId;
  const onMove = (move: PointerEvent) => {
    if (!ownPointer(move) || fired) return;
    if (Math.hypot(move.clientX - startX, move.clientY - startY) > MOVE_TOLERANCE_PX) end(false);
  };
  const onRelease = (release: PointerEvent) => {
    if (ownPointer(release)) end(true);
  };
  const onScroll = () => end(false);
  // Android raises the context menu on a long press. A trigger with its own menu keeps it, and
  // the tooltip gives way; otherwise the browser's menu is replaced by the tooltip.
  const yieldToOwnMenu = () => {
    pendingMenu = null;
    end(false);
  };
  const onMenuCapture = (menu: Event) => {
    pendingMenu = menu;
    stopTimer();
    // A handler that stops the event keeps it from reaching the bubble listener below.
    setTimeout(() => {
      if (pendingMenu === menu) yieldToOwnMenu();
    }, 0);
  };
  const onMenu = (menu: Event) => {
    pendingMenu = null;
    if (menu.defaultPrevented) {
      yieldToOwnMenu();
      return;
    }
    menu.preventDefault();
    fire();
  };
  const listen = (add: boolean) => {
    if (!add) {
      doc.removeEventListener("pointermove", onMove, true);
      doc.removeEventListener("pointerup", onRelease, true);
      doc.removeEventListener("pointercancel", onRelease, true);
      doc.removeEventListener("scroll", onScroll, true);
      doc.removeEventListener("contextmenu", onMenuCapture, true);
      doc.removeEventListener("contextmenu", onMenu);
      return;
    }
    doc.addEventListener("pointermove", onMove, true);
    doc.addEventListener("pointerup", onRelease, true);
    doc.addEventListener("pointercancel", onRelease, true);
    doc.addEventListener("scroll", onScroll, { capture: true, passive: true });
    doc.addEventListener("contextmenu", onMenuCapture, true);
    doc.addEventListener("contextmenu", onMenu);
  };
  const press = { event, end };
  active = press;
  listen(true);
}

let shownTimer: ReturnType<typeof setTimeout> | null = null;

function closeShownAfter(delay: number) {
  if (closeShown === null) return;
  if (shownTimer !== null) clearTimeout(shownTimer);
  shownTimer = setTimeout(() => closeShown?.(), delay);
}

// The touch that closes it still does what it would have done.
function showUntilNextTouch(doc: Document, tooltip: LongPressTooltip) {
  closeShown?.();
  const close = () => {
    if (closeShown !== close) return;
    closeShown = null;
    if (shownTimer !== null) clearTimeout(shownTimer);
    shownTimer = null;
    doc.removeEventListener("pointerdown", close, true);
    doc.removeEventListener("scroll", close, true);
    tooltip.close();
  };
  closeShown = close;
  doc.addEventListener("pointerdown", close, true);
  doc.addEventListener("scroll", close, { capture: true, passive: true });
}

/** Swallows the click the long press ends in; call the result when the press ends. */
function suppressClickOn(trigger: HTMLElement) {
  const doc = trigger.ownerDocument;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stop = () => {
    if (timer !== null) clearTimeout(timer);
    doc.removeEventListener("click", swallow, true);
    doc.removeEventListener("pointerdown", stop, true);
  };
  const swallow = (click: Event) => {
    if (!trigger.contains(click.target as Node | null)) return;
    click.preventDefault();
    click.stopImmediatePropagation();
    stop();
  };
  doc.addEventListener("click", swallow, true);
  doc.addEventListener("pointerdown", stop, true);
  return (afterRelease: boolean) => {
    if (afterRelease) timer = setTimeout(stop, CLICK_AFTER_RELEASE_MS);
    else stop();
  };
}
