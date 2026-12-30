// The engine of the trainer: it starts and ends a session, and holds the only key that reads everything.
import {
  exportPrivate,
  hashToken,
  idOf,
  importPrivate,
  newIdentity,
  trainerToken,
} from "../shared/crypto";
import type { Clock } from "./clock";
import type { CheckinConfig } from "./config";
import { type Link, linkThrough } from "./link";
import { followSession, isOver, type LiveSession, type Person, type SessionKeys } from "./live-session";
import { type RelayClient, RelayFailure } from "./relay-client";
import type { Store } from "./store";

export type { Person } from "./live-session";

const RECORD = "trainer";
const SECRET = "owner-secret";

export type TrainerErrorKey = "wrong-secret" | "no-answer" | "link-mismatch" | "other-session" | "other-tab" | "not-ended";

/** Adds the key of the text that tells the person, in their language, what happened. */
const told = <E extends Error>(key: TrainerErrorKey, error: E) => Object.assign(error, { key });

export interface TrainerView {
  /** `polling` is also the status until the socket is open. `offline` covers every load that fails. */
  status: "none" | "live" | "polling" | "offline" | "over";
  people: Person[];
  /** The participants whose latest state cannot be read. */
  unreadable: number;
  /** Those of `unreadable` that are not in `people`, because no state of theirs was ever read. */
  unlisted: number;
  joining: boolean;
  expiresAt: number | null;
  /** Whether `start` works without typing the owner secret. */
  secretKept: boolean;
}

/** Each action rejects with a RelayFailure if the relay did not take it, and then changes nothing. */
export interface Trainer {
  readonly view: TrainerView;
  onChange(listener: (view: TrainerView) => void): () => void;
  /** The time on the clock of the relay, for the times of the view. */
  now(): number;
  /**
   * Without a secret, it uses the one that this browser keeps. `keep` stores a typed one for the next session.
   * The trainer link is never available again.
   */
  start(ownerSecret?: string, keep?: boolean): Promise<{ joinLink: string; trainerLink: string }>;
  joinLink(): string;
  markSeen(personId: string): Promise<void>;
  markDone(personId: string): Promise<void>;
  /** Without an ID, it marks the messages of all people. */
  markMessagesSeen(personId?: string): Promise<void>;
  remove(personId: string): Promise<void>;
  /** Removes the `unlisted`. It does not reject when the relay refuses one: `failure` tells why. */
  removeUnlisted(): Promise<{ removed: number; failure?: unknown }>;
  setJoining(open: boolean): Promise<void>;
  /** Deletes everything on the relay, then the keys in this browser. */
  end(): Promise<void>;
  forgetSecret(): Promise<void>;
}

/** Rejects if the trainer link cannot be opened. The message says what to do. */
export async function startTrainer(a: {
  config: CheckinConfig;
  link: Link;
  store: Store;
  relay: RelayClient;
  clock: Clock;
  pageUrl: URL;
  /** Null for an embedded document: its links open the document itself. */
  openingPage: URL | null;
}): Promise<Trainer> {
  const { config, store, relay, clock, pageUrl, openingPage } = a;
  const listeners = new Set<(view: TrainerView) => void>();
  let active: LiveSession | null = null;
  let over = false;
  let secretKept = (await store.get<string>(SECRET)) !== undefined;
  let starting: ReturnType<Trainer["start"]> | null = null;

  function viewOf(): TrainerView {
    const nothing = { people: [], unreadable: 0, unlisted: 0, joining: false, expiresAt: null };
    return { ...(active?.view() ?? { status: over ? "over" : "none", ...nothing }), secretKept };
  }

  let view = viewOf();
  let shown = JSON.stringify(view);

  function show(): void {
    const next = viewOf();
    const text = JSON.stringify(next);
    if (text === shown) return;
    shown = text;
    view = next;
    for (const listener of listeners) listener(view);
  }

  function current(): LiveSession {
    if (active === null) throw new Error("Start a session first.");
    return active;
  }

  function close(): void {
    active?.stop();
    active = null;
    over = true;
    show();
  }

  const isOf = (sessionId: string, saved: SessionKeys | undefined): saved is SessionKeys =>
    saved?.sessionId === sessionId;

  async function deleteKeys(sessionId: string): Promise<void> {
    await store.update<SessionKeys>(RECORD, (saved) => (isOf(sessionId, saved) ? undefined : saved));
  }

  async function follow(keys: SessionKeys): Promise<void> {
    const { sessionId } = keys;
    if (active?.sessionId === sessionId) return;
    active?.stop();
    over = false;
    const session = followSession({
      keys,
      relay,
      clock,
      changed: show,
      async over() {
        await deleteKeys(sessionId);
        if (active === session) close();
      },
      async read(seqs) {
        await store.update<SessionKeys>(RECORD, (saved) => {
          if (!isOf(sessionId, saved)) return saved;
          const highest = { ...saved.seqs };
          for (const [id, seq] of Object.entries(seqs)) highest[id] = Math.max(seq, highest[id] ?? seq);
          return { ...saved, seqs: highest };
        });
      },
    });
    active = session;
    await session.open();
    show();
  }

  // The links.

  function linkTo(url: URL, fragment: string): string {
    if (openingPage) return linkThrough(openingPage, fragment, url.pathname + url.search);
    url.hash = fragment;
    return url.href;
  }

  function joinLinkOf(sessionId: string): string {
    // The root of a single document is its folder, and nothing is served there for it.
    const url = new URL(config.standalone ? pageUrl : new URL(config.root, pageUrl));
    url.search = "";
    return linkTo(url, `checkin=${sessionId}`);
  }

  function trainerLinkOf(sessionId: string, scalar: string): string {
    return linkTo(new URL(pageUrl), `checkin-trainer=${sessionId}.${scalar}`);
  }

  /** Gives null when the session of the link is over. */
  async function openLink(sessionId: string, scalar: string): Promise<SessionKeys | null> {
    let found: Awaited<ReturnType<RelayClient["session"]>>;
    try {
      found = await relay.session(sessionId);
    } catch (error) {
      if (isOver(error)) return null;
      const { code } = error as RelayFailure;
      throw told("no-answer", new RelayFailure(code, "checkin: the relay did not answer. Open the trainer link again."));
    }
    const { publicKey, expiresAt } = found;
    try {
      // Without this, a relay could give the key of another session.
      if ((await idOf(publicKey)) !== sessionId) throw new Error("The key is not the one of the session.");
      const privateKey = await importPrivate(scalar, publicKey);
      return { sessionId, publicKey, privateKey, token: await trainerToken(scalar, sessionId), expiresAt, seqs: {} };
    } catch {
      throw told("link-mismatch", new Error("checkin: the trainer link does not match the session. Copy the whole link again."));
    }
  }

  /** The key of a session that still runs can be the only copy, so nothing replaces it. */
  async function refuseToReplace({ sessionId }: SessionKeys): Promise<void> {
    try {
      await relay.session(sessionId);
    } catch (error) {
      if (isOver(error)) return deleteKeys(sessionId);
    }
    const message = "checkin: this browser holds another session. End it first, or open the trainer link in another browser.";
    throw told("other-session", new Error(message));
  }

  // The actions.

  async function start(typed: string | undefined, keep: boolean): ReturnType<Trainer["start"]> {
    if ((await store.get(RECORD)) !== undefined) throw new Error("End the current session first.");
    const kept = await store.get<string>(SECRET);
    const secret = typed?.trim() || kept;
    if (!secret) throw new Error("Type the owner secret first.");

    const { id: sessionId, keys: pair, publicKey } = await newIdentity(true);
    const scalar = await exportPrivate(pair.privateKey);
    const token = await trainerToken(scalar, sessionId);
    const privateKey = await importPrivate(scalar, publicKey);

    let expiresAt: number;
    try {
      const trainerTokenHash = await hashToken(token);
      ({ expiresAt } = await relay.createSession(secret, {
        publicKey,
        trainerTokenHash,
        expiresAfter: config.expiresAfter,
      }));
    } catch (error) {
      if (!(error instanceof RelayFailure) || error.code !== "unauthorised") throw error;
      if (secret === kept) await forgetSecret();
      throw told("wrong-secret", error);
    }

    const keys: SessionKeys = { sessionId, publicKey, privateKey, token, expiresAt, seqs: {} };
    const saved = await store.update<SessionKeys>(RECORD, (other) => other ?? keys);
    if (!isOf(sessionId, saved)) {
      await relay.endSession(sessionId, token);
      throw told("other-tab", new Error("Another tab has started a session. End it first."));
    }
    // Not awaited: in Firefox, it waits for the answer of the person.
    void store.persist();
    if (keep) {
      await store.update<string>(SECRET, () => secret);
      secretKept = true;
    }
    await follow(keys);
    return { joinLink: joinLinkOf(sessionId), trainerLink: trainerLinkOf(sessionId, scalar) };
  }

  async function forgetSecret(): Promise<void> {
    await store.update(SECRET, () => undefined);
    secretKept = false;
    show();
  }

  async function refresh(): Promise<void> {
    secretKept = (await store.get<string>(SECRET)) !== undefined;
    const saved = await store.get<SessionKeys>(RECORD);
    if (active !== null && !isOf(active.sessionId, saved)) close();
    if (saved) await follow(saved);
    show();
  }

  const trainer: Trainer = {
    get view() {
      return view;
    },

    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    now: () => active?.now() ?? clock.now(),

    start(ownerSecret, keep = false) {
      starting ??= start(ownerSecret, keep).finally(() => {
        starting = null;
      });
      return starting;
    },

    joinLink: () => joinLinkOf(current().sessionId),
    markSeen: async (id) => current().markSeen(id),
    markDone: async (id) => current().markDone(id),
    markMessagesSeen: async (id) =>
      id === undefined ? current().markAllMessagesSeen() : current().markMessagesSeen(id),
    remove: async (id) => current().remove(id),
    removeUnlisted: async () => current().removeUnlisted(),
    setJoining: async (open) => current().setJoining(open),

    async end() {
      const { sessionId } = current();
      const saved = await store.get<SessionKeys>(RECORD);
      if (isOf(sessionId, saved)) {
        try {
          await relay.endSession(sessionId, saved.token);
        } catch (error) {
          if (!isOver(error)) {
            const { code } = error as RelayFailure;
            const message = "The relay did not confirm the end, so nothing was deleted yet. Try again.";
            throw told("not-ended", new RelayFailure(code, message));
          }
        }
        await deleteKeys(sessionId);
      }
      if (active?.sessionId === sessionId) close();
    },

    forgetSecret,
  };

  let saved = await store.get<SessionKeys>(RECORD);
  if (a.link?.kind === "trainer" && !isOf(a.link.sessionId, saved)) {
    if (saved) await refuseToReplace(saved);
    const keys = await openLink(a.link.sessionId, a.link.scalar);
    if (keys) {
      saved = await store.update<SessionKeys>(RECORD, (other) => other ?? keys);
      // Another tab has started a session in the meantime.
      if (saved && !isOf(keys.sessionId, saved)) await refuseToReplace(saved);
    } else {
      saved = undefined;
      over = true;
    }
  }
  store.watch(() => {
    refresh().catch((error: unknown) => console.error("checkin: the browser did not read the change.", error));
  });
  if (saved) await follow(saved);
  show();
  return trainer;
}
