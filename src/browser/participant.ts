// The engine of a participant: it decides what leaves the browser, and when.
// Every tab works on one record in the store, so that together they are one participant.
import {
  fits,
  idOf,
  newIdentity,
  newToken,
  open,
  parseAnswer,
  parseProgress,
  seal,
  SealError,
  sharedKey,
} from "../shared/crypto";
import {
  type Answer,
  type Envelope,
  type Help,
  LIMITS,
  type Message,
  type ParticipantState,
  type Place,
  type Progress,
} from "../shared/protocol";
import type { Clock } from "./clock";
import { tagOf } from "./derived";
import type { Link } from "./head";
import type { Page } from "./page";
import { currentProvider, onProgress } from "./progress";
import { type RelayClient, RelayFailure } from "./relay-client";
import type { Store } from "./store";

const RECORD = "participant";
const REMOVALS = "removals";
const SECOND = 1000;
/** The time between two sends of progress, and between two questions for the answer to something new. */
const EVERY = 15 * SECOND;
/** A request or a message counts as new for this long. */
const NEW = 120 * SECOND;
/** The time between two questions after that, so that a full session stays within the free plan of Cloudflare. */
const EVERY_LATER = 60 * SECOND;
const RETRY = [2, 4, 8, 16, 60].map((delay) => delay * SECOND);
/** Longer than the last send and the removal together. After it, any tab finishes a departure that a closed tab began. */
const LEAVING = 60 * SECOND;
/** Longer than a request can take. */
const ON_ITS_WAY = 25 * SECOND;

/** `offline` also covers a relay that answers with an error: the state waits in the browser for the next try. */
export type Status = "none" | "invited" | "sharing" | "paused" | "offline" | "over" | "removed";

export interface View {
  status: Status;
  /** Also true while `status` is offline, which hides whether sharing is paused. */
  joined: boolean;
  paused: boolean;
  name: string;
  help: "none" | "waiting" | "seen";
  messages: (Message & { seen: boolean })[];
  expiresAt: number | null;
  region: string | null;
  joining: boolean;
  /** As the trainer page has it, and 0 when this browser does not know it. */
  lastChange: number;
  /** What the trainer page puts after the name if another person has the same one. */
  tag: string;
}

/** A change resolves once it is stored. The view then tells whether it has reached the relay. */
export interface Participant {
  readonly view: View;
  onChange(listener: (view: View) => void): () => void;
  /** Rejects with a RelayFailure if the relay did not take the participant. */
  join(name: string): Promise<void>;
  rename(name: string): Promise<void>;
  askHelp(text?: string): Promise<void>;
  cancelHelp(): Promise<void>;
  /** Rejects with a SealError if the state becomes too large, and keeps nothing. */
  send(text: string): Promise<void>;
  deleteMessage(id: string): Promise<void>;
  setPaused(paused: boolean): Promise<void>;
  /** What the next send holds. */
  data(): ParticipantState;
  /** Rejects with a RelayFailure if nothing was deleted yet. Without a participant, it drops the invitation. */
  leave(): Promise<void>;
}

interface Person {
  id: string;
  keys: CryptoKeyPair;
  publicKey: string;
  token: string;
}

interface Session {
  phase: "invited" | "joined";
  sessionId: string;
  trainerKey: string;
  expiresAt: number;
  region: string;
  joining: boolean;
  /** When the last state that the relay took was sent. A record of an earlier version has none. */
  deliveredAt?: number;
  /** Made at the first try to join, and used again by the next one. */
  person: Person | null;
  name: string;
  paused: boolean;
  place: Place | null;
  progress: Progress | null;
  help: Help | null;
  helpSeen: boolean;
  messages: Message[];
  messagesSeen: string[];
  answeredAt: number;
  /** The tab used last: only this one reports the place and the progress. */
  tab: string;
  seq: number;
  // Each change has a number. These are the last change, the last one that cannot wait,
  // the last one that a tab began to send, and the last one that the relay has.
  version: number;
  urgent: number;
  taken: number;
  sent: number;
  /** When a tab last began to send. */
  sentAt: number;
  /** Set while the person leaves, and 0 otherwise. Nothing is sent in that time. */
  leavingUntil: number;
}

/** A row that must go from the relay, although the browser has deleted everything else. */
interface Removal {
  sessionId: string;
  id: string;
  token: string;
  /** Not before this time, because a send can still be on its way. */
  from: number;
  expiresAt: number;
}

/** After the end, only the reason stays. A link that could not be checked yet waits as `link`. */
type Saved = Session | { phase: "link"; sessionId: string } | { phase: "over" | "removed" };

function isSession(saved: Saved | undefined): saved is Session {
  return saved?.phase === "invited" || saved?.phase === "joined";
}

const hasJoined = (saved: Saved | undefined): saved is Session & { phase: "joined" } =>
  isSession(saved) && saved.phase === "joined";

export const NO_VIEW: View = {
  status: "none",
  joined: false,
  paused: false,
  name: "",
  help: "none",
  messages: [],
  expiresAt: null,
  region: null,
  joining: false,
  lastChange: 0,
  tag: "",
};

export const fitsLength = (text: string, longest: number) => text !== "" && text.length <= longest;

function checkLength(value: string, longest: number, what: string): string {
  const text = value.trim();
  if (!fitsLength(text, longest)) throw new RangeError(`${what} must have 1 to ${longest} characters.`);
  return text;
}

async function newPerson(): Promise<Person> {
  return { ...(await newIdentity(false)), token: newToken() };
}

/** The provider belongs to the site, so a wrong value must not stop help and messages. */
function readProgress(): Progress | null {
  try {
    return parseProgress(currentProvider().read());
  } catch (error) {
    console.warn("checkin: the progress provider failed, so no progress is sent.", error);
    return null;
  }
}

function changed(session: Session, change: Partial<Session>, urgent: boolean): Session {
  const version = session.version + 1;
  return { ...session, ...change, version, urgent: urgent ? version : session.urgent };
}

function contentOf(session: Session, sentAt: number): ParticipantState {
  const { name, paused, place, progress, help, messages } = session;
  return { name, sentAt, paused, place, progress, help, messages };
}

/** Long titles must not stop help and messages, so progress goes first, then the place. */
function thatFits(content: ParticipantState): ParticipantState {
  const smaller = [content, { ...content, progress: null }, { ...content, progress: null, place: null }];
  return smaller.find(fits) ?? content;
}

/** The time of the next try, after growing delays. */
function retries(clock: Clock) {
  let failures = 0;
  return {
    at: null as number | null,
    fail() {
      this.at = clock.now() + RETRY[Math.min(failures, RETRY.length - 1)]!;
      failures++;
    },
    clear() {
      this.at = null;
      failures = 0;
    },
  };
}

export async function startParticipant(a: {
  link: Link;
  store: Store;
  relay: RelayClient;
  page: Page;
  clock: Clock;
}): Promise<Participant> {
  const { store, relay, page, clock } = a;
  const tab = newToken();
  const listeners = new Set<(view: View) => void>();

  let saved = await store.get<Saved>(RECORD);
  /** An invitation to another session than the one that the person has joined. It lives in this page only. */
  let invitation: Session | null = null;
  /** The session of a link that the relay has not confirmed yet. */
  let wanted: string | null = null;

  let offline = false;
  const sendRetry = retries(clock);
  const linkRetry = retries(clock);
  const removalRetry = retries(clock);
  /** The last urgent change that this tab could not send, so that it waits for its next try. */
  let urgentTried = 0;
  /** The person uses this tab, and the record does not say so yet. */
  let claiming = false;
  let removalAt: number | null = 0;
  let removing = false;
  let heardAt = Number.NEGATIVE_INFINITY;
  /** When this tab last became visible. */
  let shownAt = Number.NEGATIVE_INFINITY;
  let expiryCheckAt = 0;
  let sending: Promise<void> | null = null;
  let asking = false;
  let joiningNow: Promise<void> | null = null;
  const timers = new Map<string, () => void>();

  // The view.

  function viewOf(): View {
    const session = invitation ?? saved;
    if (!isSession(session) || (wanted !== null && session.phase === "invited")) {
      const phase = session?.phase ?? "none";
      const status = wanted !== null || phase === "link" ? "offline" : (phase as "none" | "over" | "removed");
      return { ...NO_VIEW, status };
    }
    const { phase, expiresAt, region, joining, paused, help, helpSeen, messagesSeen } = session;
    if (phase === "invited") {
      return { ...NO_VIEW, status: "invited", expiresAt, region, joining };
    }
    return {
      status: offline ? "offline" : paused ? "paused" : "sharing",
      joined: true,
      paused,
      name: session.name,
      help: help === null ? "none" : helpSeen ? "seen" : "waiting",
      messages: session.messages.map((message) => ({ ...message, seen: messagesSeen.includes(message.id) })),
      expiresAt,
      region,
      joining,
      lastChange: session.deliveredAt ?? 0,
      tag: tagOf(session.person!.id),
    };
  }

  let view = viewOf();

  function show(): void {
    const next = viewOf();
    if (JSON.stringify(next) === JSON.stringify(view)) return;
    view = next;
    for (const listener of listeners) listener(view);
  }

  // The record.

  async function update(change: (saved: Saved | undefined) => Saved | undefined): Promise<void> {
    saved = await store.update<Saved>(RECORD, change);
    show();
  }

  function isOf(session: Session, other: Saved | undefined): other is Session {
    return isSession(other) && other.sessionId === session.sessionId && other.person?.id === session.person?.id;
  }

  /** Changes the record only if it still holds this participant: another tab can leave at any time. */
  async function updateOf(session: Session, change: (session: Session) => Saved | undefined): Promise<boolean> {
    let found = false;
    await update((current) => {
      found = isOf(session, current);
      return found ? change(current as Session) : current;
    });
    return found;
  }

  function joinedSession(): Session | null {
    return invitation === null && hasJoined(saved) ? saved : null;
  }

  /** Stores a change of the person, which goes to the relay at once. */
  async function act(change: (session: Session) => Partial<Session> | null): Promise<void> {
    const session = joinedSession();
    let done = false;
    if (session) {
      done = await updateOf(session, (current) => {
        const part = change(current);
        if (part === null) return current;
        const next = changed(current, part, true);
        if (!fits(contentOf({ ...next, place: null, progress: null }, clock.now()))) throw new SealError("too-large");
        return next;
      });
    }
    if (!done) throw new Error("Join the session first.");
    plan();
  }

  /** Deletes everything if the relay says that the session or the participant is gone. */
  async function endedBy(error: unknown, session: Session): Promise<boolean> {
    if (!(error instanceof RelayFailure)) return false;
    if (error.code !== "not-found" && error.code !== "blocked") return false;
    const phase = error.code === "blocked" ? "removed" : "over";
    await updateOf(session, () => ({ phase }));
    return true;
  }

  // Timers. `plan` sets them again after each change.

  function at(name: string, time: number, run: () => void): void {
    const start = () => {
      timers.delete(name);
      run();
    };
    timers.set(name, clock.after(Math.max(0, time - clock.now()), start));
  }

  /** A time in the future comes from a clock that was set back since, so it does not count. */
  const afterPause = (last: number, pause = EVERY) => (last > clock.now() ? 0 : last + pause);

  function sendAt(session: Session): number {
    if (session.urgent > Math.max(session.taken, urgentTried)) return 0;
    return sendRetry.at ?? afterPause(session.sentAt);
  }

  /** The times of the request and of the messages that wait for an answer. */
  const waitingTimes = ({ help, messages, messagesSeen }: Session): number[] => [
    ...(help === null ? [] : [help.openedAt]),
    ...messages.filter(({ id }) => !messagesSeen.includes(id)).map(({ sentAt }) => sentAt),
  ];

  function askAt(waiting: number[]): number {
    const now = clock.now();
    const isNew = waiting.some((time) => time <= now && now < time + NEW);
    const isBack = shownAt <= now && shownAt > heardAt;
    return afterPause(heardAt, isNew || isBack ? EVERY : EVERY_LATER);
  }

  function plan(): void {
    for (const cancel of timers.values()) cancel();
    timers.clear();
    const now = clock.now();

    if (removalAt !== null && !removing) {
      if (removalAt <= now) void remove();
      else at("removal", removalAt, () => void remove());
    }
    if (wanted !== null && linkRetry.at !== null) at("link", linkRetry.at, () => void retryLink());
    if (!isSession(saved)) return;
    if (saved.leavingUntil > 0) return at("leave", saved.leavingUntil, () => void finishLeaving().catch(report));
    if (invitation !== null) return;
    if (!asking) at("expiry", Math.max(saved.expiresAt, expiryCheckAt), () => void checkExpiry());
    // The end of a send plans again.
    if (saved.phase === "invited" || sending) return;

    if (saved.version > saved.sent) {
      const due = sendAt(saved);
      if (due <= now) return void sendNow();
      at("send", due, () => void sendNow());
    }
    const waiting = waitingTimes(saved);
    if (!asking && page.visible() && waiting.length > 0) {
      const due = askAt(waiting);
      if (due <= now) void ask();
      else at("ask", due, () => void ask());
    }
  }

  function reached(): void {
    offline = false;
    sendRetry.clear();
  }

  // Rows that must go, also when the tab that wanted it has closed.

  /** Deletes a row that this browser gives up, now or on a later page. */
  async function giveUp({ sessionId, person, expiresAt, taken, sent, sentAt }: Session, alreadyGone = false) {
    if (person === null) return;
    const { id, token } = person;
    const now = clock.now();
    const times = alreadyGone ? [] : [now];
    // A send of a tab, maybe closed, can still arrive and bring the row back.
    if (taken > sent) times.push(Math.max(now, sentAt + ON_ITS_WAY));
    if (times.length === 0) return;
    const added = times.map((from): Removal => ({ sessionId, id, token, from, expiresAt }));
    await store.update<Removal[]>(REMOVALS, (removals = []) => [...removals, ...added]);
    removalAt = Math.min(removalAt ?? Number.POSITIVE_INFINITY, ...times);
    plan();
  }

  async function remove(): Promise<void> {
    removing = true;
    removalAt = null;
    const later: number[] = [];
    let failed = false;
    try {
      for (const { sessionId, id, token, from, expiresAt } of (await store.get<Removal[]>(REMOVALS)) ?? []) {
        if (from > clock.now()) {
          later.push(from);
          continue;
        }
        try {
          await relay.removeParticipant(sessionId, id, token);
        } catch (error) {
          const code = error instanceof RelayFailure ? error.code : null;
          // The relay deletes the row itself at the expiry.
          if (code !== "not-found" && code !== "unauthorised" && clock.now() < expiresAt) {
            failed = true;
            continue;
          }
        }
        await store.update<Removal[]>(REMOVALS, (removals = []) => {
          const rest = removals.filter((removal) => removal.id !== id || removal.from !== from);
          return rest.length > 0 ? rest : undefined;
        });
      }
    } catch (error) {
      failed = true;
      report(error);
    }
    if (failed) {
      removalRetry.fail();
      later.push(removalRetry.at!);
    } else removalRetry.clear();
    if (later.length > 0) removalAt = Math.min(removalAt ?? Number.POSITIVE_INFINITY, ...later);
    removing = false;
    plan();
  }

  /** The tab that began to leave has closed, or the page has changed. */
  async function finishLeaving(): Promise<void> {
    if (!isSession(saved) || saved.leavingUntil === 0) return;
    const session = saved;
    await giveUp(session);
    await updateOf(session, () => undefined);
    reached();
    show();
    plan();
  }

  // Sending.

  /** Sends the current state. With `force`, it does not wait for its turn. */
  async function transmit(session: Session, force: boolean): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      let taken: Session | undefined;
      await updateOf(session, (current) => {
        const now = clock.now();
        const due = force || (current.version > current.sent && sendAt(current) <= now);
        if (!due || current.leavingUntil > 0) return current;
        taken = { ...current, seq: current.seq + 1, taken: current.version, sentAt: now };
        return taken;
      });
      if (!taken) return;
      try {
        await put(taken);
        return;
      } catch (error) {
        // Another tab, or a send whose reply was lost, was faster.
        if (attempt > 0 || !(error instanceof RelayFailure) || error.code !== "stale-seq") throw error;
        const lost = taken.version;
        if (isOf(session, saved) && saved.sent >= lost) return;
        force = true;
      }
    }
  }

  async function put(session: Session): Promise<void> {
    const { sessionId, trainerKey, seq, version } = session;
    const { id, keys, publicKey, token } = session.person!;
    const direction = "to-trainer";
    const envelope = await seal(await sharedKey(keys.privateKey, trainerKey, sessionId, direction), {
      sessionId,
      participantId: id,
      publicKey,
      seq,
      direction,
      content: thatFits(contentOf(session, session.sentAt)),
    });
    const { answer, expiresAt } = await relay.putState(sessionId, token, envelope);
    heardAt = clock.now();
    const kept = await updateOf(session, (current) => ({
      ...current,
      phase: "joined",
      expiresAt,
      sent: Math.max(current.sent, version),
      deliveredAt: Math.max(current.deliveredAt ?? 0, session.sentAt),
    }));
    if (kept) return receive(session, answer);
    // The person left while this send was on its way, so it brought the row back.
    await giveUp(session);
  }

  function sendNow(): Promise<void> {
    const work = async () => {
      const session = joinedSession();
      if (!session) return;
      try {
        await transmit(session, false);
        reached();
      } catch (error) {
        if (await endedBy(error, session)) return;
        offline = true;
        sendRetry.fail();
        if (isSession(saved)) urgentTried = saved.urgent;
      }
    };
    sending ??= work().finally(() => {
      sending = null;
      show();
      plan();
    });
    return sending;
  }

  // Answers.

  async function receive(session: Session, envelope: Envelope | null): Promise<void> {
    // The relay repeats the last answer in each reply.
    if (envelope === null || envelope.seq <= session.answeredAt) return;
    const { sessionId, trainerKey } = session;
    const { id, keys } = session.person!;
    const direction = "to-participant";
    let answer: Answer;
    try {
      const key = await sharedKey(keys.privateKey, trainerKey, sessionId, direction);
      answer = parseAnswer(await open(key, { sessionId, participantId: id, direction, envelope }));
    } catch {
      // This participant holds the key too, but the relay stores an answer only with the token of the trainer.
      // An answer that does not open counts as none.
      return;
    }
    if (envelope.seq !== answer.time) return;
    await updateOf(session, (current) => {
      if (answer.time <= current.answeredAt) return current;
      const next = { ...current, answeredAt: answer.time, messagesSeen: answer.messagesSeen };
      if (current.help === null || answer.helpId !== current.help.id) return next;
      if (answer.helpStatus === "done") return changed(next, { help: null, helpSeen: false }, true);
      return { ...next, helpSeen: answer.helpStatus === "seen" };
    });
  }

  async function ask(): Promise<void> {
    const session = joinedSession();
    if (!session || asking) return;
    asking = true;
    const { id, token } = session.person!;
    try {
      const { answer, expiresAt } = await relay.answer(session.sessionId, id, token);
      if (expiresAt !== session.expiresAt) await updateOf(session, (current) => ({ ...current, expiresAt }));
      await receive(session, answer);
      if (sendRetry.at === null) offline = false;
    } catch (error) {
      if (!(await endedBy(error, session))) offline = true;
    } finally {
      heardAt = clock.now();
      asking = false;
      show();
      plan();
    }
  }

  /** The clock of this browser can be wrong, so only the relay can tell that the session is over. */
  async function checkExpiry(): Promise<void> {
    expiryCheckAt = clock.now() + RETRY.at(-1)!;
    if (joinedSession()) return ask();
    if (!isSession(saved)) return;
    const session = saved;
    try {
      await relay.session(session.sessionId);
    } catch (error) {
      await endedBy(error, session);
    }
    plan();
  }

  // The link.

  async function lookUp(sessionId: string): Promise<Session> {
    const [{ publicKey, expiresAt, joining }, { region }] = await Promise.all([relay.session(sessionId), relay.info()]);
    // Without this, a relay could give its own key and read everything.
    if ((await idOf(publicKey).catch(() => null)) !== sessionId) {
      throw new Error("checkin: the key from the relay does not match the join link. Ask the trainer for a new link.");
    }
    return {
      phase: "invited",
      sessionId,
      trainerKey: publicKey,
      expiresAt,
      region,
      joining,
      person: null,
      name: "",
      paused: false,
      place: null,
      progress: null,
      help: null,
      helpSeen: false,
      messages: [],
      messagesSeen: [],
      answeredAt: Number.NEGATIVE_INFINITY,
      tab,
      seq: 0,
      version: 0,
      urgent: 0,
      taken: 0,
      sent: 0,
      sentAt: 0,
      leavingUntil: 0,
    };
  }

  async function follow(sessionId: string): Promise<void> {
    wanted = sessionId;
    const isSame = (current: Saved | undefined): current is Session =>
      isSession(current) && current.sessionId === sessionId;
    try {
      // A try to join the session before this one can have reached the relay.
      if (isSession(saved) && !hasJoined(saved) && !isSame(saved)) await giveUp(saved);
      // Kept first, so that the next page knows the link too.
      await update((current) => (hasJoined(current) || isSame(current) ? current : { phase: "link", sessionId }));

      const found = await lookUp(sessionId);
      wanted = null;
      await update((current) => {
        if (hasJoined(current)) return current;
        // Another tab can be joining this session now.
        const { expiresAt, region, joining } = found;
        return isSame(current) ? { ...current, expiresAt, region, joining } : found;
      });
      if (hasJoined(saved) && !isSame(saved)) invitation = found;
    } catch (error) {
      if (!(error instanceof RelayFailure)) {
        wanted = null;
        await update((current) => (current?.phase === "link" ? undefined : current));
        throw error;
      }
      if (error.code === "not-found") {
        wanted = null;
        await update((current) => (hasJoined(current) ? current : { phase: "over" }));
      } else if (isSame(saved)) {
        // The invitation was checked before, so it can still be used.
        wanted = null;
      } else {
        linkRetry.fail();
      }
    } finally {
      if (wanted === null) linkRetry.clear();
      show();
      plan();
    }
  }

  async function retryLink(): Promise<void> {
    if (wanted === null) return;
    try {
      await follow(wanted);
    } catch (error) {
      console.error(error);
    }
  }

  // The place and the progress.

  /** With `used`, this tab becomes the one that reports them. */
  async function capture(used: boolean): Promise<void> {
    const session = joinedSession();
    if (!session || session.paused || (!used && !claiming && session.tab !== tab)) return;
    const here = { place: page.place(), progress: readProgress() };
    const isSame = ({ place, progress }: Session) => JSON.stringify({ place, progress }) === JSON.stringify(here);
    if (session.tab === tab && isSame(session)) return;
    // A provider can report the same click before the store has this change.
    if (used) claiming = true;
    try {
      await updateOf(session, (current) => {
        if (current.phase !== "joined" || current.paused || (!used && current.tab !== tab)) return current;
        const own = { ...current, tab };
        return isSame(current) ? own : changed(own, here, false);
      });
    } finally {
      if (used) claiming = false;
    }
    plan();
  }

  const report = (error: unknown) => console.error("checkin: the browser did not store the change.", error);

  // The actions.

  async function removeFromRelay(session: Session): Promise<void> {
    // An invitation without a try to join has nothing on the relay.
    if (session.person === null) return;
    const { id, token } = session.person;
    await updateOf(session, (current) => ({ ...current, leavingUntil: clock.now() + LEAVING }));
    try {
      await sending;
      await relay.removeParticipant(session.sessionId, id, token);
    } catch (error) {
      if (error instanceof RelayFailure && error.code === "not-found") return;
      const kept = await updateOf(session, (current) => ({ ...current, leavingUntil: 0 }));
      plan();
      // Without the record, another tab has finished the departure.
      if (kept) throw error;
      return;
    }
    if (isOf(session, saved)) await giveUp(saved, true);
  }

  async function join(name: string): Promise<void> {
    const text = checkLength(name, LIMITS.name, "The name");
    if (invitation !== null) {
      const next = invitation;
      const old = isSession(saved) ? saved : null;
      if (old) await removeFromRelay(old);
      // Another tab can have joined a session in the meantime.
      await update((current) => (hasJoined(current) && !(old && isOf(old, current)) ? current : next));
      invitation = null;
      reached();
      show();
      if (hasJoined(saved)) return plan();
    }
    if (wanted !== null || !isSession(saved) || hasJoined(saved)) throw new Error("Open a join link first.");

    const { sessionId } = saved;
    const candidate = await newPerson();
    const here = { place: page.place(), progress: readProgress(), tab };
    await update((current) => {
      if (!isSession(current) || hasJoined(current) || current.sessionId !== sessionId) return current;
      return changed({ ...current, person: current.person ?? candidate }, { ...here, name: text }, true);
    });
    const session: Saved | undefined = saved;
    // Another tab has joined in the meantime.
    if (!isSession(session) || session.phase === "joined") return;
    try {
      await transmit(session, true);
      reached();
    } catch (error) {
      if (!(await endedBy(error, session))) {
        const closed = error instanceof RelayFailure && error.code === "closed";
        await updateOf(session, (current) => {
          if (hasJoined(current)) return current;
          return { ...current, name: "", place: null, progress: null, joining: current.joining && !closed };
        });
        // Another tab was faster, with the same participant.
        if (isOf(session, saved) && hasJoined(saved)) return;
      }
      throw error;
    } finally {
      show();
      plan();
    }
  }

  const newMessage = (text: string): Message => ({
    id: crypto.randomUUID(),
    text: checkLength(text, LIMITS.message, "A message"),
    sentAt: clock.now(),
    place: page.place(),
  });

  function withMessage(session: Session, message: Message): Message[] {
    if (session.messages.length >= LIMITS.messages) {
      throw new RangeError(`There can be ${LIMITS.messages} messages at a time. Delete one first.`);
    }
    return [...session.messages, message];
  }

  const participant: Participant = {
    get view() {
      return view;
    },

    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    join(name) {
      joiningNow ??= join(name).finally(() => {
        joiningNow = null;
      });
      return joiningNow;
    },

    async rename(name) {
      const text = checkLength(name, LIMITS.name, "The name");
      await act(() => ({ name: text }));
    },

    async askHelp(text) {
      const message = text === undefined ? null : newMessage(text);
      const help: Help = { id: crypto.randomUUID(), openedAt: clock.now(), place: page.place() };
      await act((session) => {
        if (session.help !== null && message === null) return null;
        return {
          ...(session.help === null ? { help, helpSeen: false } : {}),
          ...(message === null ? {} : { messages: withMessage(session, message) }),
        };
      });
    },

    async cancelHelp() {
      await act(({ help }) => (help === null ? null : { help: null, helpSeen: false }));
    },

    async send(text) {
      const message = newMessage(text);
      await act((session) => ({ messages: withMessage(session, message) }));
    },

    async deleteMessage(id) {
      await act(({ messages }) => ({ messages: messages.filter((message) => message.id !== id) }));
    },

    async setPaused(paused) {
      const here = paused ? { place: null, progress: null } : { place: page.place(), progress: readProgress(), tab };
      await act((session) => (session.paused === paused ? null : { paused, ...here }));
    },

    data() {
      const session = joinedSession();
      if (!session) throw new Error("Join the session first.");
      return thatFits(contentOf(session, clock.now()));
    },

    async leave() {
      if (invitation !== null) {
        invitation = null;
      } else if (isSession(saved)) {
        const session = saved;
        await removeFromRelay(session);
        await updateOf(session, () => undefined);
      } else {
        wanted = null;
        await update((current) => (isSession(current) ? current : undefined));
      }
      reached();
      show();
      plan();
    },
  };

  store.watch(() => {
    const refresh = async () => {
      saved = await store.get<Saved>(RECORD);
      if (invitation !== null && hasJoined(saved) && saved.sessionId === invitation.sessionId) invitation = null;
      // Another tab has sent everything, so there is nothing to try again.
      if (isSession(saved) && saved.sent >= saved.version) reached();
      show();
      plan();
    };
    refresh().catch(report);
  });
  page.onUse(() => void capture(true).catch(report));
  page.onVisibility(() => {
    if (page.visible()) shownAt = clock.now();
    plan();
  });
  onProgress(() => void capture(false).catch(report));

  await finishLeaving();
  const linked = a.link?.kind === "join" ? a.link.sessionId : saved?.phase === "link" ? saved.sessionId : null;
  if (linked !== null && !(hasJoined(saved) && saved.sessionId === linked)) await follow(linked);

  const session = joinedSession();
  // The page before this one closed during a send that cannot wait.
  if (session && session.urgent > session.sent) sendRetry.at = 0;
  if (session && page.visible()) await capture(true);
  show();
  plan();
  return participant;
}
