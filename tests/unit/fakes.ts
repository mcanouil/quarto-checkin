// A clock, a store and a relay in memory. The encryption is the real one.
import type { Clock } from "../../src/browser/clock";
import type { Page } from "../../src/browser/page";
import type { Progress } from "../../src/browser/progress";
import { type RelayClient, RelayFailure } from "../../src/browser/relay-client";
import type { Store } from "../../src/browser/store";
import * as sealing from "../../src/shared/crypto";
import type { Answer, Envelope, ErrorCode, ParticipantState } from "../../src/shared/protocol";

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
    const key = await sealing.sharedKey(this.keys.privateKey, envelope.publicKey, sessionId, "to-trainer");
    return sealing.parseState(await sealing.open(key, { sessionId, direction: "to-trainer", envelope }));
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
export function together(first: FakeRelay, second: FakeRelay): RelayClient {
  return new Proxy({} as RelayClient, {
    get: (_target, name: keyof RelayClient) => {
      return (id: string, ...rest: unknown[]) => {
        const { client } = id === first.sessionId ? first : second;
        return (client[name] as (...args: unknown[]) => unknown)(id, ...rest);
      };
    },
  });
}
