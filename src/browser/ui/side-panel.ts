// The panel at the edge of the page. The panel of the participant and the one of the trainer are made of it.
import { button, h } from "./text";

export interface SidePanel {
  readonly element: HTMLDialogElement;
  readonly title: HTMLHeadingElement;
  /** A short text under the title. */
  readonly status: HTMLElement;
  /** The part that scrolls. */
  readonly body: HTMLElement;
  /** The part that stays at the bottom. It does not show while it is empty. */
  readonly foot: HTMLElement;
  readonly isOpen: boolean;
  /** Gives the focus to an element, or to the title. */
  open(focus?: HTMLElement): void;
  close(): void;
  /** Tells screen readers a text. */
  announce(text: string): void;
}

// The same width is in checkin.css.
const NARROW = "(max-width: 700px)";

// The header of Quarto, and the bar of the course that Atelier adds.
const BARS = ["#quarto-header", ".atelier-bar"];

/** The lowest visible edge of the bars that stay at the top of the window. */
function edgeOfBars(bars: Element[]): number {
  let edge = 0;
  for (const bar of bars) {
    const { position } = getComputedStyle(bar);
    if (position !== "fixed" && position !== "sticky") continue;
    const { top, bottom } = bar.getBoundingClientRect();
    // A sticky bar can still be further down the page.
    if (top <= edge + 1) edge = Math.max(edge, bottom);
  }
  return edge;
}

let followers = 0;
let stopWatching = () => {};

/** Keeps `--checkin-top` at the edge of the bars. Returns a function that stops it. All callers share one watch. */
export function followBars(): () => void {
  if (followers++ === 0) stopWatching = watchBars();
  return () => {
    if (--followers === 0) stopWatching();
  };
}

function watchBars(): () => void {
  const sizes = new ResizeObserver(measure);
  let watched: Element[] = [];

  function measure() {
    document.documentElement.style.setProperty("--checkin-top", `${edgeOfBars(watched)}px`);
  }

  function find() {
    const found = BARS.flatMap((selector) => [...document.querySelectorAll(selector)]);
    if (found.length !== watched.length || found.some((bar, index) => bar !== watched[index])) {
      sizes.disconnect();
      watched = found;
      for (const bar of watched) sizes.observe(bar);
    }
    measure();
  }

  // Atelier adds its bar after the load, and Quarto hides its header with a class.
  const changes = new MutationObserver(find);
  changes.observe(document.body, { childList: true, subtree: true, attributeFilter: ["class", "style"] });
  const events = ["scroll", "resize", "transitionend"];
  for (const event of events) addEventListener(event, measure, { passive: true });
  find();

  return () => {
    sizes.disconnect();
    changes.disconnect();
    for (const event of events) removeEventListener(event, measure);
  };
}

/** Whether another dialog, or the search of Quarto, is over the page. Escape is for that one. */
const isCovered = (own: Element) =>
  document.body.classList.contains("aa-Detached") ||
  [...document.querySelectorAll('dialog[open], [role="dialog"]')].some(
    (other) => other !== own && other.getClientRects().length > 0,
  );

type TextField = HTMLInputElement | HTMLTextAreaElement;
const isTextField = (element: Element | null): element is TextField =>
  element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement && element.selectionStart !== null);

export function sidePanel(a: {
  id: string;
  title: string;
  closeLabel: string;
  opener: HTMLElement;
  /** Runs before the focus goes back to the opener. */
  onClose?: () => void;
}): SidePanel {
  const { opener } = a;
  const title = h("h2", { id: `${a.id}-title`, tabindex: "-1" }, a.title);
  const status = h("div", { class: "checkin-status" });
  const body = h("div", { class: "checkin-body" });
  const foot = h("div", { class: "checkin-foot" });
  const closeButton = button("", () => close(), "quiet", "close");
  closeButton.classList.add("checkin-square");
  closeButton.setAttribute("aria-label", a.closeLabel);

  // A modal dialog silences the rest of the page, so each side has its own live region.
  const inPage = h("div", { class: "checkin-announcer", role: "status" });
  const inDialog = h("div", { class: "checkin-announcer", role: "status" });

  const element = h(
    "dialog",
    { class: "checkin-side", id: a.id, "aria-labelledby": title.id },
    inDialog,
    h("div", { class: "checkin-head" }, h("div", {}, title, status), closeButton),
    body,
    foot,
  );
  opener.setAttribute("aria-expanded", "false");
  document.body.append(h("div", { class: "checkin-ui" }, inPage, element));

  const narrow = matchMedia(NARROW);
  let isOpen = false;
  let stopFollowing = () => {};

  const showInMode = () => (narrow.matches ? element.showModal() : element.show());

  function open(focus: HTMLElement = title) {
    if (!isOpen) {
      isOpen = true;
      stopFollowing = followBars();
      element.classList.add("checkin-slides");
      showInMode();
      opener.setAttribute("aria-expanded", "true");
    }
    focus.focus();
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    const focused = document.activeElement;
    const isInCourse = focused !== null && focused !== document.body && !element.contains(focused);
    stopFollowing();
    element.close();
    opener.setAttribute("aria-expanded", "false");
    a.onClose?.();
    // Some browsers move the focus themselves when a dialog closes.
    if (isInCourse) (focused as HTMLElement).focus({ preventScroll: true });
    else opener.focus();
  }

  /** A dialog can change its mode only while it is closed, and closing it loses the focus and the scroll position. */
  function changeMode() {
    if (!isOpen) return;
    const focused = document.activeElement as HTMLElement | null;
    const isInside = element.contains(focused);
    const field = isInside && isTextField(focused) ? focused : null;
    const selection = field && ([field.selectionStart, field.selectionEnd, field.selectionDirection] as const);
    const scrolled = [body, field].map((part) => part?.scrollTop ?? 0);

    element.classList.remove("checkin-slides");
    element.close();
    showInMode();

    // A modal panel takes the focus that was in the page.
    (isInside || !narrow.matches ? focused : title)?.focus({ preventScroll: true });
    if (field && selection) field.setSelectionRange(selection[0], selection[1], selection[2] ?? undefined);
    [body, field].forEach((part, index) => {
      if (part) part.scrollTop = scrolled[index]!;
    });
  }

  narrow.addEventListener("change", changeMode);

  // The browser sends this for a modal dialog only.
  element.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  // A browser can close a dialog without asking. A change of mode also ends here, with the dialog open again.
  element.addEventListener("close", () => {
    if (!element.open) close();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    if (!isOpen || element.matches(":modal") || isCovered(element)) return;
    close();
  });

  return {
    element,
    title,
    status,
    body,
    foot,
    get isOpen() {
      return isOpen;
    },
    open,
    close,
    announce(text) {
      const isModal = isOpen && element.matches(":modal");
      inDialog.textContent = isModal ? text : "";
      inPage.textContent = isModal ? "" : text;
    },
  };
}
