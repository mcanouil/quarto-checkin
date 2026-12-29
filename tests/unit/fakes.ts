// A clock, a store and a relay in memory. The encryption is the real one.
import type { Clock } from "../../src/browser/clock";
import type { Page } from "../../src/browser/page";
import { type RelayClient, RelayFailure } from "../../src/browser/relay-client";
import type { Store } from "../../src/browser/store";
import * as sealing from "../../src/shared/crypto";
import type {
  Answer,
  Envelope,
  ErrorCode,
  LiveMessage,
  ParticipantState,
  StoredState,
  Progress,
} from "../../src/shared/protocol";

let pending = 0;
const subtle = crypto.subtle as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
for (const name of ["decrypt", "deriveBits", "deriveKey", "digest", "encrypt", "exportKey", "generateKey", "importKey"]) {
  const original = subtle[name]!;
  subtle[name] = (...args) => {
    pending++;
    return original.apply(crypto.subtle, args).finally(() => pending--);
  };
}

/** Waits until no encryption runs and nothing follows from it. */
export async function settle(): Promise<void> {
  for (let quiet = 0; quiet < 5; quiet = pending > 0 ? 0 : quiet + 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export class FakeClock implements Clock {
  time = 1_800_000_000_000;
  #timers = new Set<{ at: number; run: () => void }>();

  now() {
    return this.time;
  }

  after(delay: number, run: () => void) {
    const timer = { at: this.time + delay, run };
    this.#timers.add(timer);
    return () => void this.#timers.delete(timer);
  }

  /** Runs each timer at its own time, with everything that follows from it. */
  async advance(duration: number) {
    const end = this.time + duration;
    await settle();
    for (;;) {
      const next = [...this.#timers].filter(({ at }) => at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.#timers.delete(next);
      this.time = Math.max(this.time, next.at);
      next.run();
      await settle();
    }
    this.time = end;
  }
}

/** The records of one browser. Each tab opens its own store on them. */
export class FakeBrowser {
  readonly records = new Map<string, unknown>();
  #listeners = new Map<Store, Set<() => void>>();

  tab(): Store {
    const { records } = this;
    const listeners = new Set<() => void>();
    const store: Store = {
      get: async <T>(key: string) => records.get(key) as T | undefined,
      update: async <T>(key: string, change: (value: T | undefined) => T | undefined) => {
        const value = change(records.get(key) as T | undefined);
        // A copy, as in IndexedDB: a change in place must not count.
        if (value === undefined) records.delete(key);
        else records.set(key, structuredClone(value));
        for (const [other, heard] of this.#listeners) {
          if (other !== store) for (const listener of heard) listener();
        }
        return value;
      },
      watch: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      persist: async () => true,
    };
    this.#listeners.set(store, listeners);
    return store;
  }
}

export class FakePage implements Page {
  title = "Setup";
  shown = true;
  #used: (() => void)[] = [];
  #visibility: (() => void)[] = [];

  place() {
    return { title: this.title, path: `/${this.title}.html`, heading: null };
  }

  visible() {
    return this.shown;
  }

  onUse(listener: () => void) {
    this.#used.push(listener);
  }

  onVisibility(listener: () => void) {
    this.#visibility.push(listener);
  }

  /** The person goes to another place in this tab. */
  use(title = this.title) {
    this.title = title;
    for (const listener of this.#used) listener();
  }

  show(shown: boolean) {
    this.shown = shown;
    for (const listener of this.#visibility) listener();
  }
}

export class FakeProvider {
  progress: Progress = { modules: [], boxes: { ticked: 0, total: 20 } };
  #changed: (() => void)[] = [];

  read() {
    return this.progress;
  }

  subscribe(changed: () => void) {
    this.#changed.push(changed);
  }

  tick() {
    const { boxes, modules } = this.progress;
    this.progress = { modules, boxes: { ...boxes, ticked: boxes.ticked + 1 } };
    for (const changed of this.#changed) changed();
  }
}

interface Row {
  token: string;
  envelope: Envelope;
  answer: Envelope | null;
}

/** Answers as the relay does, and holds the trainer's key to read what it received. */
export class FakeRelay {
  readonly calls: string[] = [];
  /** Every envelope that was sent, also those that were refused. */
  readonly sent: Envelope[] = [];
  readonly rows = new Map<string, Row>();
  /** The next calls of these names fail with the code, until it is removed. */
  readonly failures = new Map<string, ErrorCode | "offline">();
  joining = true;
  /** Holds each send until it is released. */
  gate: Promise<void> = Promise.resolve();

  private constructor(
    private readonly keys: CryptoKeyPair,
    public publicKey: string,
    readonly sessionId: string,
    private readonly clock: FakeClock,
    public expiresAt: number,
  ) {}

  static async start(clock: FakeClock) {
    const keys = await sealing.newKeyPair(false);
    const publicKey = await sealing.publicKeyText(keys.publicKey);
    return new FakeRelay(keys, publicKey, await sealing.idOf(publicKey), clock, clock.now() + 72 * 3_600_000);
  }

  get client(): RelayClient {
    const call = async <T>(name: string, work: () => T): Promise<T> => {
      this.calls.push(name);
      const code = this.failures.get(name) ?? this.failures.get("*");
      if (code) throw new RelayFailure(code);
      return work();
    };
    const row = (id: string, token: string) => {
      const found = this.rows.get(id);
      if (found?.token !== token) throw new RelayFailure("unauthorised");
      return found;
    };
    const { expiresAt } = this;
    return {
      info: () => call("info", () => ({ version: 1, region: "eu" })),
      session: () => call("session", () => ({ publicKey: this.publicKey, expiresAt, joining: this.joining })),
      putState: async (_session, token, envelope) => {
        this.sent.push(envelope);
        await this.gate;
        return call("putState", () => {
          const known = this.rows.get(envelope.participantId);
          if (!known && !this.joining) throw new RelayFailure("closed");
          if (known) row(envelope.participantId, token);
          if (known && envelope.seq <= known.envelope.seq) throw new RelayFailure("stale-seq");
          const answer = known?.answer ?? null;
          this.rows.set(envelope.participantId, { token, envelope, answer });
          return { answer, expiresAt: this.expiresAt };
        });
      },
      answer: (_session, id, token) =>
        call("answer", () => ({ answer: row(id, token).answer, expiresAt: this.expiresAt })),
      removeParticipant: (_session, id) => call("removeParticipant", () => void this.rows.delete(id)),
    } as Partial<RelayClient> as RelayClient;
  }

  count(name: string) {
    return this.calls.filter((call) => call === name).length;
  }

  async read(envelope: Envelope): Promise<ParticipantState> {
    const { sessionId } = this;
    const { participantId } = envelope;
    const key = await sealing.sharedKey(this.keys.privateKey, envelope.publicKey, sessionId, "to-trainer");
    return sealing.parseState(await sealing.open(key, { sessionId, participantId, direction: "to-trainer", envelope }));
  }

  /** The state of the only participant. */
  async state(): Promise<ParticipantState> {
    const [row, ...others] = [...this.rows.values()];
    if (!row || others.length > 0) throw new Error(`The relay holds ${this.rows.size} participants.`);
    return this.read(row.envelope);
  }

  /** Stores an answer of the trainer. Returns its envelope, so that a test can change it or send it again. */
  async reply(content: Partial<Answer>): Promise<Envelope> {
    const [row] = [...this.rows.values()];
    const { participantId, publicKey } = row!.envelope;
    const answer: Answer = { helpId: null, helpStatus: null, messagesSeen: [], time: this.clock.now(), ...content };
    const { sessionId } = this;
    const direction = "to-participant";
    const key = await sealing.sharedKey(this.keys.privateKey, publicKey, sessionId, direction);
    const envelope = await sealing.seal(key, {
      sessionId,
      participantId,
      publicKey: this.publicKey,
      seq: answer.time,
      direction,
      content: answer,
    });
    row!.answer = envelope;
    return envelope;
  }
}

/** One relay that holds the sessions of both. */
type Held = Pick<FakeRelay, "sessionId" | "client">;

export function together(first: Held, second: Held): RelayClient {
  return new Proxy({} as RelayClient, {
    get: (_target, name: keyof RelayClient) => {
      return (id: string, ...rest: unknown[]) => {
        const { client } = id === first.sessionId ? first : second;
        return (client[name] as (...args: unknown[]) => unknown)(id, ...rest);
      };
    },
  });
}

export const OWNER_SECRET = "the-secret-of-the-owner";

/** A relay for the engine of the trainer, which starts the session itself. */
export class TrainerRelay {
  readonly calls: string[] = [];
  /** The arguments of each call, as text. */
  readonly requests: string[] = [];
  readonly failures = new Map<string, ErrorCode | "offline">();
  readonly rows = new Map<string, StoredState>();
  readonly sessions: string[] = [];
  readonly blocked = new Set<string>();
  /** The participants whom the relay fails to remove. */
  readonly stuck = new Set<string>();
  sessionId = "";
  publicKey = "";
  expiresAt = 0;
  joining = true;
  over = false;
  socketWorks = true;
  /** Holds the reply of `states`, which is read before the wait, until it is released. */
  gate: Promise<void> = Promise.resolve();
  #tokenHash = "";
  #sockets = new Set<{ message(m: LiveMessage): void; closed(): void }>();

  constructor(readonly clock: FakeClock) {}

  get client(): RelayClient {
    const call = async <T>(
      name: string,
      args: unknown[],
      work: () => T | Promise<T>,
      token?: string,
    ): Promise<T> => {
      this.calls.push(name);
      this.requests.push(JSON.stringify([name, ...args, token]));
      const code = this.failures.get(name) ?? this.failures.get("*");
      if (code) throw new RelayFailure(code);
      if (name !== "createSession" && (this.over || this.clock.now() >= this.expiresAt)) {
        throw new RelayFailure("not-found");
      }
      if (token !== undefined && (await sealing.hashToken(token)) !== this.#tokenHash) {
        throw new RelayFailure("unauthorised");
      }
      return work();
    };
    return {
      createSession: (secret, a) =>
        call("createSession", [a], async () => {
          if (secret !== OWNER_SECRET) throw new RelayFailure("unauthorised");
          this.rows.clear();
          this.over = false;
          this.joining = true;
          this.publicKey = a.publicKey;
          this.#tokenHash = a.trainerTokenHash;
          this.sessionId = await sealing.idOf(a.publicKey);
          this.sessions.push(this.sessionId);
          this.expiresAt = this.clock.now() + a.expiresAfter * 3_600_000;
          return { sessionId: this.sessionId, expiresAt: this.expiresAt };
        }),
      session: (id) =>
        call("session", [id], () => {
          if (id !== this.sessionId) throw new RelayFailure("not-found");
          return { publicKey: this.publicKey, expiresAt: this.expiresAt, joining: this.joining };
        }),
      states: async (id, token) => {
        const reply = await call(
          "states",
          [id],
          () => ({
            now: this.clock.now(),
            joining: this.joining,
            expiresAt: this.expiresAt,
            states: [...this.rows.values()],
          }),
          token,
        );
        await this.gate;
        return reply;
      },
      putAnswer: (id, participantId, token, envelope) =>
        call(
          "putAnswer",
          [id, participantId, envelope],
          () => {
            const row = this.rows.get(participantId);
            if (!row) throw new RelayFailure("bad-request");
            if (row.answer !== null && envelope.seq < row.answer.seq) throw new RelayFailure("stale-seq");
            this.store({ ...row, answer: envelope });
          },
          token,
        ),
      setJoining: (id, token, open) =>
        call(
          "setJoining",
          [id, open],
          () => {
            this.joining = open;
            this.push({ type: "session", joining: open });
          },
          token,
        ),
      removeParticipant: (id, participantId, token) =>
        call(
          "removeParticipant",
          [id, participantId],
          () => {
            if (this.stuck.has(participantId)) throw new RelayFailure("offline");
            this.blocked.add(participantId);
            this.drop(participantId);
          },
          token,
        ),
      endSession: (id, token) =>
        call(
          "endSession",
          [id],
          () => {
            this.over = true;
            this.rows.clear();
            this.push({ type: "ended" });
          },
          token,
        ),
      live: (id, token, on) => {
        this.calls.push("live");
        this.requests.push(JSON.stringify(["live", id, token]));
        queueMicrotask(() => {
          if (!this.socketWorks) return on.closed();
          this.#sockets.add(on);
          on.message({ type: "ready", now: this.clock.now() });
        });
        return () => void this.#sockets.delete(on);
      },
    } as Partial<RelayClient> as RelayClient;
  }

  get openSockets() {
    return this.#sockets.size;
  }

  count(name: string) {
    return this.calls.filter((call) => call === name).length;
  }

  push(message: LiveMessage) {
    for (const socket of this.#sockets) socket.message(structuredClone(message));
  }

  store(state: StoredState) {
    this.rows.set(state.participantId, state);
    this.push({ type: "state", state });
  }

  drop(participantId: string) {
    this.rows.delete(participantId);
    this.push({ type: "removed", participantId });
  }

  /** Closes the open sockets, and refuses the new ones until `socketWorks` is true. */
  cut() {
    this.socketWorks = false;
    const sockets = [...this.#sockets];
    this.#sockets.clear();
    for (const { closed } of sockets) closed();
  }
}

/** A participant without an engine. `ahead` is the error of the clock of that person. */
export class FakePerson {
  seq = 0;

  private constructor(
    private readonly relay: TrainerRelay,
    private readonly keys: CryptoKeyPair,
    readonly publicKey: string,
    readonly id: string,
    private content: ParticipantState,
    private readonly ahead: number,
  ) {}

  static async join(relay: TrainerRelay, name: string, a: { ahead?: number; id?: string } = {}) {
    const { ahead = 0 } = a;
    let keys: CryptoKeyPair;
    let publicKey: string;
    let id: string;
    do {
      keys = await sealing.newKeyPair(false);
      publicKey = await sealing.publicKeyText(keys.publicKey);
      id = await sealing.idOf(publicKey);
    } while (a.id !== undefined && !id.startsWith(a.id));
    const content: ParticipantState = {
      name,
      sentAt: 0,
      paused: false,
      place: null,
      progress: null,
      help: null,
      messages: [],
    };
    const person = new FakePerson(relay, keys, publicKey, id, content, ahead);
    await person.send();
    return person;
  }

  now() {
    return this.relay.clock.now() + this.ahead;
  }

  async send(change: Partial<ParticipantState> = {}) {
    this.content = { ...this.content, ...change, sentAt: this.now() };
    this.seq++;
    const { sessionId } = this.relay;
    const direction = "to-trainer";
    const { id: participantId, publicKey, seq, content } = this;
    const key = await sealing.sharedKey(this.keys.privateKey, this.relay.publicKey, sessionId, direction);
    const envelope = await sealing.seal(key, { sessionId, participantId, publicKey, seq, direction, content });
    const answer = this.relay.rows.get(participantId)?.answer ?? null;
    const state: StoredState = { participantId, envelope, answer, receivedAt: this.relay.clock.now() };
    this.relay.store(state);
    return state;
  }

  askHelp(id: string) {
    return this.send({ help: { id, openedAt: this.now(), place: { title: "Setup", path: "/", heading: null } } });
  }

  say(...ids: string[]) {
    const place = { title: "Setup", path: "/", heading: null };
    const messages = ids.map((id) => ({ id, text: `Text of ${id}`, sentAt: this.now(), place }));
    return this.send({ messages: [...this.content.messages, ...messages] });
  }

  /** The answer that this person reads. */
  async answer(): Promise<Answer | null> {
    const envelope = this.relay.rows.get(this.id)?.answer;
    if (!envelope) return null;
    const { sessionId } = this.relay;
    const direction = "to-participant";
    const key = await sealing.sharedKey(this.keys.privateKey, this.relay.publicKey, sessionId, direction);
    return sealing.parseAnswer(await sealing.open(key, { sessionId, participantId: this.id, direction, envelope }));
  }
}
