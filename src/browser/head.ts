// Entry point of checkin-head.js, the first script of the page.
// It takes the link out of the address before any other script can read it.
import type { CheckinApi } from "./main";

export type Link =
  | { kind: "join"; sessionId: string }
  | { kind: "trainer"; sessionId: string; scalar: string }
  | null;

const ANY_LINK = /^#checkin(-trainer)?=/;
// base64url without padding: an ID has 16 bytes, and a private key has 32.
const JOIN = /^#checkin=([\w-]{22})$/;
const TRAINER = /^#checkin-trainer=([\w-]{22})\.([\w-]{43})$/;

function readLink(fragment: string): Link {
  const join = JOIN.exec(fragment);
  if (join) return { kind: "join", sessionId: join[1]! };
  const trainer = TRAINER.exec(fragment);
  if (trainer) return { kind: "trainer", sessionId: trainer[1]!, scalar: trainer[2]! };
  return null;
}

const fragment = location.hash;
// A malformed link is removed too, because it can hold a part of a key.
if (ANY_LINK.test(fragment)) history.replaceState(history.state, "", location.href.slice(0, -fragment.length));

// The same object that an early provider creates, so that `provide()` works before checkin.js loads.
const api: Partial<CheckinApi> = (window.quartoCheckin ??= {
  provide(provider) {
    this.provider = provider;
  },
});
api.link = readLink(fragment);

// A link to the page that is already open changes the fragment only, and loads nothing.
addEventListener("hashchange", () => {
  if (ANY_LINK.test(location.hash)) location.reload();
});
