// Entry point of checkin-open.js, the only script of the opening page.
// The browser keeps the first address of a page where every script can read it, even after a change of the address.
// So a link opens this page, and the key never is in the address of a page with other scripts.
import { handOver, onThisSite, reloadOnLink, splitLink } from "./link";
import { whenParsed } from "./local-set";

function targetOf(page: string | null): URL | null {
  if (page === null) return null;
  try {
    const url = new URL(page, location.href);
    url.hash = "";
    return onThisSite(url) ? url : null;
  } catch {
    return null;
  }
}

function open(fragment: string, target: URL | null): boolean {
  if (target === null) return false;
  try {
    handOver(fragment);
  } catch {
    return false;
  }
  location.replace(target);
  return true;
}

const { fragment, page } = splitLink(location.hash);
history.replaceState(null, "", location.pathname + location.search);
const target = targetOf(page);
reloadOnLink();
if (!open(fragment, target)) {
  whenParsed(() => {
    document.getElementById("message")!.hidden = false;
    if (target === null) return;
    const course = document.querySelector("a")!;
    course.href = target.href;
    course.hidden = false;
  });
}
