// A set kept in the browser, or in memory when the browser refuses storage.

/** The start of every key of this site. Read after the page has loaded. */
export function storagePrefix(): string {
  const config = JSON.parse(document.getElementById("checkin-config")?.textContent ?? "{}") as { root?: string };
  return `checkin:${new URL(config.root ?? "./", location.href).pathname}:`;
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

/** Runs once the page is parsed: the script is loaded in `<head>`. */
export function whenParsed(start: () => void): void {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
}
