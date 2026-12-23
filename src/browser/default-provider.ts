// The provider for a site without its own: the boxes of the check lists, and
// one module made of the pages opened from the sidebar.
import type { ProgressProvider } from "./progress";

const BOXES = "input[data-checkin-item]";

/** A set kept in the browser, or in memory when the browser refuses storage. */
function storedSet(key: string) {
  let values = new Set<string>();
  let refused = false;
  const load = () => {
    if (refused) return values;
    try {
      values = new Set(JSON.parse(localStorage.getItem(key) ?? "[]") as string[]);
    } catch {
      refused = true;
    }
    return values;
  };
  const set = (value: string, present: boolean) => {
    // Loaded first, so that a change made in another tab is not lost.
    load();
    if (present) values.add(value);
    else values.delete(value);
    try {
      localStorage.setItem(key, JSON.stringify([...values]));
    } catch {
      refused = true;
    }
  };
  return { load, set };
}

/** One name for a page: `a/index.html` is `a/`, and `b.html` is `b`. */
const pagePath = (url: URL) => url.pathname.replace(/\/index\.html$/, "/").replace(/\.html$/, "");

const sidebarPages = () =>
  new Set(
    [...document.querySelectorAll<HTMLAnchorElement>("#quarto-sidebar a.sidebar-link[href]")]
      .map((link) => new URL(link.href))
      .filter((url) => url.origin === location.origin)
      .map(pagePath),
  );

const boxes = () => [...document.querySelectorAll<HTMLInputElement>(BOXES)];

export function defaultProvider(): ProgressProvider {
  const listeners: (() => void)[] = [];
  const notify = () => {
    for (const listener of listeners) listener();
  };
  let visited: ReturnType<typeof storedSet> | undefined;

  const start = () => {
    const config = JSON.parse(document.getElementById("checkin-config")?.textContent ?? "{}") as { root?: string };
    const prefix = `checkin:${new URL(config.root ?? "./", location.href).pathname}:`;
    const ticks = storedSet(`${prefix}ticks`);
    visited = storedSet(`${prefix}pages`);
    visited.set(pagePath(new URL(location.href)), true);

    const paint = () => {
      const ticked = ticks.load();
      for (const box of boxes()) box.checked = ticked.has(box.dataset.checkinItem!);
    };
    paint();
    document.addEventListener("change", (event) => {
      const box = event.target;
      if (!(box instanceof HTMLInputElement) || !box.matches(BOXES)) return;
      // Items with the same text share one tick.
      for (const other of boxes()) {
        if (other.dataset.checkinItem === box.dataset.checkinItem) other.checked = box.checked;
      }
      ticks.set(box.dataset.checkinItem!, box.checked);
      notify();
    });
    notify();
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();

  return {
    read() {
      const pages = sidebarPages();
      const opened = visited ? [...visited.load()].filter((path) => pages.has(path)).length : 0;
      const title = document.querySelector(".sidebar-title, .navbar-title")?.textContent?.trim() || document.title;
      const all = boxes();
      return {
        modules: pages.size > 0 ? [{ title, opened, total: pages.size }] : [],
        boxes: { ticked: all.filter((box) => box.checked).length, total: all.length },
      };
    },
    subscribe(changed) {
      listeners.push(changed);
    },
  };
}
