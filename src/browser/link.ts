// The links of a session: their format, and the way from the opening page to a page of the course.

export type Link =
  | { kind: "join"; sessionId: string }
  | { kind: "trainer"; sessionId: string; scalar: string }
  | null;

const ANY_LINK = /^#checkin(-trainer)?=/;
// base64url without padding: an ID has 16 bytes, and a private key has 32.
const JOIN = /^#checkin=([\w-]{22})$/;
const TRAINER = /^#checkin-trainer=([\w-]{22})\.([\w-]{43})$/;
const HANDOVER = "checkin:link";

function readLink(fragment: string): Link {
  const join = JOIN.exec(fragment);
  if (join) return { kind: "join", sessionId: join[1]! };
  const trainer = TRAINER.exec(fragment);
  if (trainer) return { kind: "trainer", sessionId: trainer[1]!, scalar: trainer[2]! };
  return null;
}

/** Whether both addresses share their storage. The origin of a `data:` or `javascript:` address is "null", as for a file. */
export const onThisSite = (url: URL) => url.protocol === location.protocol && url.origin === location.origin;

/** A link that opens `page`, a path of this site, through the opening page. */
export function linkThrough(openingPage: URL, fragment: string, page: string): string {
  const url = new URL(openingPage);
  url.hash = `${fragment}&page=${page}`;
  return url.href;
}

/** The two parts of a link that `linkThrough` made. */
export function splitLink(hash: string): { fragment: string; page: string | null } {
  const parts = /^([^&]*)&page=(.+)$/.exec(hash);
  return parts ? { fragment: parts[1]!, page: parts[2]! } : { fragment: hash, page: null };
}

/** Keeps the link for the next page of this tab. Throws when the browser refuses to store. */
export function handOver(fragment: string): void {
  if (readLink(fragment)) sessionStorage.setItem(HANDOVER, fragment);
}

function takeHandedOver(): string {
  try {
    const fragment = sessionStorage.getItem(HANDOVER) ?? "";
    sessionStorage.removeItem(HANDOVER);
    return fragment;
  } catch {
    return "";
  }
}

/**
 * The link that opened this page. It is removed from where it was, so a second call gives null.
 * An embedded document has no opening page, so its links are in its own address.
 */
export function openedLink(): Link {
  const handedOver = takeHandedOver();
  const fragment = location.hash;
  if (!ANY_LINK.test(fragment)) return readLink(handedOver);
  // A malformed link is removed too, because it can hold a part of a key.
  history.replaceState(history.state, "", location.href.slice(0, -fragment.length));
  return readLink(fragment);
}

/** A link to the page that is already open changes the fragment only, and loads nothing. */
export function reloadOnLink(): void {
  addEventListener("hashchange", () => {
    if (ANY_LINK.test(location.hash)) location.reload();
  });
}
