// A set kept in the browser, or in memory when the browser refuses storage.
import { siteRoot } from "./config";
import type { Link } from "./head";

/** The start of every key of this site. Read after the page has loaded. */
export function storagePrefix(): string {
  return `checkin:${siteRoot()}:`;
}

export function storedSet(key: string) {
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
    if (load().has(value) === present) return;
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

/** Whether this browser has opened a join link of this site. Call it once the page is parsed. */
export function joinLinkOpened(link: Link): boolean {
  const key = `${storagePrefix()}joined`;
  const here = link?.kind === "join";
  try {
    if (here) localStorage.setItem(key, "1");
    return here || localStorage.getItem(key) !== null;
  } catch {
    return here;
  }
}

/** Runs once the page is parsed: the script is loaded in `<head>`. */
export function whenParsed(start: () => void): void {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
}
