// The provider for a site without its own: the boxes of the check lists, and
// one module made of the pages opened from the sidebar after a join link.
import { boxes, onTick } from "./check-lists";
import type { Link } from "./head";
import { joinLinkOpened, storagePrefix, storedSet, whenParsed } from "./local-set";
import type { ProgressProvider } from "./progress";

/** One name for a page: `a/index.html` is `a/`, and `b.html` is `b`. */
const pagePath = (url: URL) => url.pathname.replace(/\/index\.html$/, "/").replace(/\.html$/, "");

const sidebarPages = () =>
  new Set(
    [...document.querySelectorAll<HTMLAnchorElement>("#quarto-sidebar a.sidebar-link[href]")]
      .map((link) => new URL(link.href))
      .filter((url) => url.origin === location.origin)
      .map(pagePath),
  );

export function defaultProvider(link: Link): ProgressProvider {
  const listeners: (() => void)[] = [];
  const notify = () => {
    for (const listener of listeners) listener();
  };
  let visited: ReturnType<typeof storedSet> | undefined;

  onTick(notify);
  whenParsed(() => {
    if (!joinLinkOpened(link)) return;
    visited = storedSet(`${storagePrefix()}pages`);
    visited.set(pagePath(new URL(location.href)), true);
    notify();
  });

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
