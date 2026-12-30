// Entry point of checkin-open.js, the only script of the opening page.
// The browser keeps the first address of a page where every script can read it, even after a change of the address.
// So a link opens this page, and the key never is in the address of a page with other scripts.
import { handOver, onThisSite, reloadOnLink, splitLink } from "./link";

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

function tryHandOver(fragment: string): boolean {
  try {
    handOver(fragment);
    return true;
  } catch {
    return false;
  }
}

function showMessage(target: URL | null): void {
  document.getElementById("message")!.hidden = false;
  if (target === null) return;
  const course = document.querySelector("a")!;
  course.href = target.href;
  course.hidden = false;
}

const { fragment, page } = splitLink(location.hash);
history.replaceState(null, "", location.pathname + location.search);
const target = targetOf(page);
reloadOnLink();
if (target && tryHandOver(fragment)) location.replace(target);
else showMessage(target);
