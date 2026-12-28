// What the participant engine knows of the page and of its tab.
import type { Place } from "../shared/protocol";

const HEADINGS = "main :is(h2, h3, h4, h5, h6):not(nav *)";
const SCROLL_PAUSE = 250;

export interface Page {
  place(): Place;
  visible(): boolean;
  /** Tells that the person uses this tab, and not another one. */
  onUse(listener: () => void): void;
  onVisibility(listener: () => void): void;
}

/** A heading that nobody can read, for example in a hidden tab, is not one that the person reached. */
function isShown(element: Element): boolean {
  // Safari before 17.4 has no checkVisibility.
  if (typeof element.checkVisibility !== "function") return element.getClientRects().length > 0;
  return element.checkVisibility({ visibilityProperty: true });
}

/** The last shown heading that has reached the upper third of the window. */
function currentHeading(): string | null {
  const reached = [...document.querySelectorAll(HEADINGS)].filter(
    (heading) => isShown(heading) && heading.getBoundingClientRect().top <= innerHeight / 3,
  );
  return reached.at(-1)?.textContent?.trim() || null;
}

export const browserPage: Page = {
  place: () => ({
    title: document.querySelector("h1.title")?.textContent?.trim() || document.title,
    path: location.pathname,
    heading: currentHeading(),
  }),

  visible: () => document.visibilityState === "visible",

  onUse(listener) {
    // Before the page handles the event, so that a tick already belongs to this tab.
    for (const type of ["click", "keydown"]) document.addEventListener(type, listener, { capture: true });
    addEventListener("focus", listener);
    document.addEventListener("visibilitychange", () => {
      if (browserPage.visible()) listener();
    });
    let pause: ReturnType<typeof setTimeout> | undefined;
    const scrolled = () => {
      clearTimeout(pause);
      pause = setTimeout(listener, SCROLL_PAUSE);
    };
    addEventListener("scroll", scrolled, { passive: true });
  },

  onVisibility(listener) {
    document.addEventListener("visibilitychange", listener);
  },
};
