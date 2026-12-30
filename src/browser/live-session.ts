// One session, as the browser of the trainer follows it: it reads the states and seals the answers.
import { open, parseAnswer, parseState, seal, sharedKey } from "../shared/crypto";
import type { Answer, LiveMessage, ParticipantState, StoredState } from "../shared/protocol";
import type { Clock } from "./clock";
import { quietFrom, TAG_LENGTH, tagOf } from "./derived";
import { type RelayClient, RelayFailure } from "./relay-client";

const POLL_EVERY = 10_000;

/** Every time is on the clock of the relay. */
export interface Person {
  id: string;
  name: string;
  /** The start of the ID, when another person has the same name. */
  tag: string | null;
  state: ParticipantState;
  helpStatus: "none" | "waiting" | "seen";
  helpSince: number | null;
  /** When each message of the state was sent, by its ID. */
  messageTimes: Record<string, number>;
  lastChange: number;
  quiet: boolean;
  /** The IDs of the messages that the trainer has not marked as seen. */
  newMessages: string[];
}

export interface SessionKeys {
  sessionId: string;
  publicKey: string;
  privateKey: CryptoKey;
  token: string;
  expiresAt: number;
  /** The highest number that was read from each participant, so that the relay cannot show an older state. */
  seqs: Record<string, number>;
}

interface Row {
  publicKey: string;
  /** Null until one state could be read. */
  state: ParticipantState | null;
  seq: number;
  receivedAt: number;
  unreadable: boolean;
  answer: Answer | null;
}

const NO_ANSWER: Answer = { helpId: null, helpStatus: null, messagesSeen: [], time: 0 };

export const isOver = (error: unknown) => error instanceof RelayFailure && error.code === "not-found";

function helpStatusOf({ state, answer }: Row): Person["helpStatus"] {
  if (!state?.help) return "none";
  if (answer?.helpId !== state.help.id || answer.helpStatus === null) return "waiting";
  return answer.helpStatus === "seen" ? "seen" : "none";
}

function newMessagesOf({ state, answer }: Row): string[] {
  const seen = new Set(answer?.messagesSeen);
  return (state?.messages ?? []).map(({ id }) => id).filter((id) => !seen.has(id));
}

/** Two names that look the same give the same text: a character that shows nothing does not count. */
const lookOf = (name: string) => name.normalize("NFKC").replace(/[\p{Cc}\p{Cf}]/gu, "").trim().toLowerCase();

/** Two people can type the same name, so each gets a part of the ID that the others do not have. */
function withTags(people: Person[]): Person[] {
  const groups = new Map<string, Person[]>();
  for (const person of people) {
    const name = lookOf(person.name);
    groups.set(name, [...(groups.get(name) ?? []), person]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    let length = TAG_LENGTH;
    while (new Set(group.map(({ id }) => tagOf(id, length))).size < group.length) length++;
    for (const person of group) person.tag = tagOf(person.id, length);
  }
  return people;
}

export type LiveSession = ReturnType<typeof followSession>;

export function followSession(a: {
  keys: SessionKeys;
  relay: RelayClient;
  clock: Clock;
  changed(): void;
  /** The relay says that the session is over. */
  over(): Promise<void>;
  /** Stores the numbers that were read. */
  read(seqs: Record<string, number>): Promise<void>;
}) {
  const { keys, relay, clock, changed, over } = a;
  const { sessionId, privateKey, token } = keys;
  const rows = new Map<string, Row>();
  const seqs = new Map(Object.entries(keys.seqs));
  const timers: (() => void)[] = [];
  const answering = new Map<string, Promise<void>>();

  let { expiresAt } = keys;
  let joining = true;
  /** The clock of the relay minus the clock of this browser. */
  let ahead = 0;
  let stopped = false;
  let reachable = true;
  let connected = false;
  let closeSocket: (() => void) | null = null;
  let waitingLoad: Promise<void> | null = null;
  let queue: Promise<void> = Promise.resolve();

  const now = () => clock.now() + ahead;

  /** One change at a time: what arrives during a load is newer than the load, so it comes after. */
  function enqueue(work: () => void | Promise<void>): Promise<void> {
    queue = queue
      .then(async () => {
        if (!stopped) await work();
      })
      .catch((error: unknown) => console.error("checkin: a change of the session was not read.", error))
      .then(update);
    return queue;
  }

  function update(): void {
    if (stopped) return;
    plan();
    changed();
  }

  // Timers. `plan` sets them again after each change.

  function plan(): void {
    for (const cancel of timers.splice(0)) cancel();
    const at = (time: number, run: () => void) => timers.push(clock.after(Math.max(0, time - now()), run));

    if (!connected || !reachable) at(now() + POLL_EVERY, poll);
    // Only the relay can tell that the session is over, because the clock of this browser can change.
    at(expiresAt > now() ? expiresAt : now() + POLL_EVERY, () => void load());
    const changes = [...rows.values()].filter(({ state }) => state && !state.paused).map((row) => quietFrom(row.receivedAt));
    const next = Math.min(...changes.filter((time) => time > now()));
    if (Number.isFinite(next)) at(next, update);
  }

  function poll(): void {
    connect();
    void load();
  }

  // Reading.

  function connect(): void {
    if (closeSocket !== null) return;
    closeSocket = relay.live(sessionId, token, {
      message: receive,
      closed() {
        closeSocket = null;
        connected = false;
        void load();
      },
    });
  }

  function receive(message: LiveMessage): void {
    if (message.type === "ready") {
      connected = true;
      void load();
      return;
    }
    void enqueue(async () => {
      if (message.type === "state") {
        await readRow(message.state);
        await saveSeqs();
      } else if (message.type === "removed") rows.delete(message.participantId);
      else if (message.type === "session") joining = message.joining;
      else if (message.type === "ended") await over();
    });
  }

  function load(): Promise<void> {
    // A load that has not begun yet reads everything that this one would.
    waitingLoad ??= enqueue(async () => {
      waitingLoad = null;
      let reply: Awaited<ReturnType<RelayClient["states"]>>;
      try {
        reply = await relay.states(sessionId, token);
      } catch (error) {
        if (isOver(error)) return over();
        reachable = false;
        return;
      }
      reachable = true;
      ahead = reply.now - clock.now();
      ({ joining, expiresAt } = reply);
      const present = new Set(reply.states.map(({ participantId }) => participantId));
      for (const id of rows.keys()) if (!present.has(id)) rows.delete(id);
      await Promise.all(reply.states.map(readRow));
      await saveSeqs();
    });
    return waitingLoad;
  }

  async function readRow({ participantId, envelope, answer, receivedAt }: StoredState): Promise<void> {
    const { publicKey, seq } = envelope;
    const row = rows.get(participantId) ?? {
      publicKey,
      state: null,
      seq: Number.NEGATIVE_INFINITY,
      receivedAt,
      unreadable: false,
      answer: null,
    };
    rows.set(participantId, row);

    // An answer arrives with the state that the browser has already.
    if (seq === row.seq) row.unreadable = false;
    else if (seq > row.seq) {
      try {
        if (seq < (seqs.get(participantId) ?? seq)) throw new Error("The state is older than the last one.");
        const direction = "to-trainer";
        const key = await sharedKey(privateKey, publicKey, sessionId, direction);
        const state = parseState(await open(key, { sessionId, participantId, direction, envelope }));
        Object.assign(row, { publicKey, state, seq, receivedAt, unreadable: false } satisfies Partial<Row>);
      } catch {
        // The view counts it, and the last state that could be read stays.
        row.unreadable = true;
      }
    }

    // The key of the row is the one that the ID of the participant proves. The relay chose the key of this envelope.
    if (answer === null || row.state === null || answer.seq <= (row.answer?.time ?? Number.NEGATIVE_INFINITY)) return;
    try {
      const direction = "to-participant";
      const key = await sharedKey(privateKey, row.publicKey, sessionId, direction);
      const content = parseAnswer(await open(key, { sessionId, participantId, direction, envelope: answer }));
      if (answer.seq === content.time) keepAnswer(row, content);
    } catch {
      // The participant holds the key too, but the relay stores an answer only with the token of the trainer.
      // An answer that does not open counts as none.
    }
  }

  function keepAnswer(row: Row, answer: Answer): void {
    if (answer.time > (row.answer?.time ?? Number.NEGATIVE_INFINITY)) row.answer = answer;
  }

  async function saveSeqs(): Promise<void> {
    const news = [...rows].filter(([id, { state, seq }]) => state && seq > (seqs.get(id) ?? Number.NEGATIVE_INFINITY));
    if (news.length === 0) return;
    for (const [id, { seq }] of news) seqs.set(id, seq);
    await a.read(Object.fromEntries(seqs));
  }

  // Writing.

  async function ask(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      if (isOver(error)) await over();
      throw error;
    }
  }

  /** Sends the next answer. `change` gives null when there is nothing to say. */
  async function sendAnswer(id: string, change: (row: Row) => Partial<Answer> | null): Promise<void> {
    // Without the socket, another browser of the trainer can have answered since the last load.
    if (!connected) await load();
    for (let attempt = 0; ; attempt++) {
      const row = rows.get(id);
      const part = row?.state ? change(row) : null;
      if (!row?.state || part === null) return;
      const last = row.answer ?? NO_ANSWER;
      const present = new Set(row.state.messages.map((message) => message.id));
      const answer: Answer = {
        ...last,
        messagesSeen: last.messagesSeen.filter((message) => present.has(message)),
        ...part,
        time: Math.max(now(), last.time + 1),
      };
      const direction = "to-participant";
      const envelope = await seal(await sharedKey(privateKey, row.publicKey, sessionId, direction), {
        sessionId,
        participantId: id,
        publicKey: keys.publicKey,
        seq: answer.time,
        direction,
        content: answer,
      });
      try {
        await relay.putAnswer(sessionId, id, token, envelope);
      } catch (error) {
        const code = error instanceof RelayFailure ? error.code : null;
        // Another browser has answered, or the participant has left: the load tells which.
        if (attempt > 0 || (code !== "stale-seq" && code !== "bad-request")) throw error;
        await load();
        continue;
      }
      keepAnswer(row, answer);
      return update();
    }
  }

  /** An answer replaces the one before, so two for one person must not be made from the same one. */
  function answerTo(id: string, change: (row: Row) => Partial<Answer> | null): Promise<void> {
    const work = () => ask(() => sendAnswer(id, change));
    const sent = (answering.get(id) ?? Promise.resolve()).then(work, work);
    answering.set(id, sent);
    return sent;
  }

  const markHelp = (id: string, helpStatus: "seen" | "done") =>
    answerTo(id, (row) => {
      const status = helpStatusOf(row);
      if (status === "none" || status === helpStatus) return null;
      return { helpId: row.state!.help!.id, helpStatus };
    });

  function markMessages(id: string): Promise<void> {
    return answerTo(id, (row) =>
      newMessagesOf(row).length === 0 ? null : { messagesSeen: row.state!.messages.map((message) => message.id) },
    );
  }

  /** Those whose state this browser never read. They are not in the list, so nothing else can remove them. */
  const unlisted = () => [...rows].flatMap(([id, row]) => (row.unreadable && !row.state ? [id] : []));

  return {
    sessionId,
    now,

    /** Resolves after the first load, whether the relay answers or not. */
    open(): Promise<void> {
      connect();
      return load();
    },

    stop(): void {
      stopped = true;
      for (const cancel of timers.splice(0)) cancel();
      closeSocket?.();
    },

    view() {
      const people = [...rows].flatMap(([id, row]): Person[] => {
        const { state, receivedAt } = row;
        if (!state) return [];
        const helpStatus = helpStatusOf(row);
        const onRelayClock = (time: number) => Math.min(time + receivedAt - state.sentAt, receivedAt);
        return [
          {
            id,
            name: state.name,
            tag: null,
            state,
            helpStatus,
            helpSince: helpStatus === "none" ? null : onRelayClock(state.help!.openedAt),
            messageTimes: Object.fromEntries(state.messages.map((m) => [m.id, onRelayClock(m.sentAt)])),
            lastChange: receivedAt,
            quiet: !state.paused && now() >= quietFrom(receivedAt),
            newMessages: newMessagesOf(row),
          },
        ];
      });
      const status: "live" | "polling" | "offline" = !reachable ? "offline" : connected ? "live" : "polling";
      const unreadable = [...rows.values()].filter((row) => row.unreadable).length;
      return { status, people: withTags(people), unreadable, unlisted: unlisted().length, joining, expiresAt };
    },

    markSeen: (id: string) => markHelp(id, "seen"),
    markDone: (id: string) => markHelp(id, "done"),
    markMessagesSeen: markMessages,

    async markAllMessagesSeen(): Promise<void> {
      const results = await Promise.allSettled([...rows.keys()].map(markMessages));
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    },

    async remove(id: string): Promise<void> {
      await ask(() => relay.removeParticipant(sessionId, id, token));
      await enqueue(() => void rows.delete(id));
    },

    /** Gives how many the relay removed, also when it did not remove all of them. */
    async removeUnlisted(): Promise<{ removed: number; failure?: unknown }> {
      let outcome: { removed: number; failure?: unknown } = { removed: 0 };
      // One step of the queue: the notices of the relay wait behind it, so the view changes once.
      await enqueue(async () => {
        const ids = unlisted();
        const results = await Promise.allSettled(
          ids.map((id) => ask(() => relay.removeParticipant(sessionId, id, token))),
        );
        const gone = ids.filter((_, index) => results[index]!.status === "fulfilled");
        for (const id of gone) rows.delete(id);
        const failed = results.find((result) => result.status === "rejected");
        outcome = { removed: gone.length, ...(failed && { failure: failed.reason }) };
      });
      return outcome;
    },

    async setJoining(open: boolean): Promise<void> {
      await ask(() => relay.setJoining(sessionId, token, open));
      await enqueue(() => {
        joining = open;
      });
    },
  };
}
