// A relay with one session, in the memory of the page. It follows the protocol in relay/README.md.
import { idOf, newIdentity, seal, sharedKey } from "../shared/crypto";
import type { ErrorCode, LiveMessage, StoredState } from "../shared/protocol";
import { type Content, firstPeople, STEPS } from "./people";

/** The owner secret of the demonstration, which its page tells everybody. */
const KEY = "demo";

interface Session {
  id: string;
  publicKey: string;
  expiresAt: number;
  joining: boolean;
  rows: Map<string, StoredState>;
  timers: ReturnType<typeof setTimeout>[];
}

interface Person {
  id: string;
  name: string;
  publicKey: string;
  key: CryptoKey;
  seq: number;
  last: Content;
}

const NOTHING: Content = { paused: false, place: null, progress: null, help: null, messages: [] };

type Send = (message: LiveMessage) => void;

class Refusal extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const notFound = () => new Refusal("not-found", 404, "The simulated session is over. Start a new one.");

export class DemoRelay {
  #session: Session | null = null;
  readonly #sockets = new Set<Send>();

  /** Answers a request as the relay does. `path` starts after `/v1/`. */
  async answer(method: string, path: string, token: string | null, body: string | null): Promise<Response> {
    try {
      return Response.json(await this.#handle(method, path.split("/"), token, body === null ? null : JSON.parse(body)));
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      const { code, status, message } = error;
      return Response.json({ relay: "checkin", code, message }, { status });
    }
  }

  /** Gives the function that stops the messages. */
  listen(send: Send): () => void {
    this.#sockets.add(send);
    send({ type: "ready", now: Date.now() });
    return () => void this.#sockets.delete(send);
  }

  async #handle(method: string, path: string[], token: string | null, body: any): Promise<unknown> {
    const [, id, part, participantId, answer] = path;
    if (method === "POST" && id === undefined) return this.#create(token, body);

    const session = this.#session;
    if (session === null || session.id !== id) throw notFound();
    const { publicKey, expiresAt, joining, rows } = session;
    const request = [method, part, answer].filter(Boolean).join(" ");
    switch (request) {
      case "GET":
        return { publicKey, expiresAt, joining };
      case "GET states":
        return { now: Date.now(), joining, expiresAt, states: [...rows.values()] };
      case "PATCH":
        session.joining = body.joining;
        this.#push({ type: "session", joining: body.joining });
        return {};
      case "DELETE":
        this.#end(session);
        return {};
      case "DELETE participants":
        rows.delete(participantId!);
        this.#push({ type: "removed", participantId: participantId! });
        return {};
      case "PUT participants answer": {
        const row = rows.get(participantId!);
        if (!row) throw new Refusal("bad-request", 400, "This participant has left.");
        this.#store(session, { ...row, answer: body });
        return {};
      }
      default:
        throw new Refusal("bad-request", 400, "The simulated relay does not know this request.");
    }
  }

  async #create(token: string | null, body: { publicKey: string; expiresAfter: number }) {
    if (token !== KEY) throw new Refusal("unauthorised", 401, `Type "${KEY}" as the owner secret of this simulation.`);
    const { publicKey, expiresAfter } = body;
    const now = Date.now();
    const session: Session = {
      id: await idOf(publicKey),
      publicKey,
      expiresAt: now + expiresAfter * 3_600_000,
      joining: true,
      rows: new Map(),
      timers: [],
    };

    const people = new Map<string, Person>();
    const join = async (name: string) => {
      const person = await newcomer(session, name);
      people.set(name, person);
      return person;
    };
    for (const { name, ago, content } of firstPeople(now)) {
      await this.#send(session, await join(name), content, now - ago);
    }
    for (const { after, name, next } of STEPS) {
      const act = async () => {
        const known = people.get(name);
        // Nobody joins a closed session, and a person who was removed does not come back.
        if (known ? !session.rows.has(known.id) : !session.joining) return;
        const person = known ?? (await join(name));
        const now = Date.now();
        await this.#send(session, person, next(person.last, now), now);
      };
      session.timers.push(setTimeout(() => void act(), after));
    }
    this.#session = session;
    return { sessionId: session.id, expiresAt: session.expiresAt };
  }

  async #send(session: Session, person: Person, content: Content, at: number) {
    person.last = content;
    const envelope = await seal(person.key, {
      sessionId: session.id,
      participantId: person.id,
      publicKey: person.publicKey,
      seq: ++person.seq,
      direction: "to-trainer",
      content: { ...content, name: person.name, sentAt: at },
    });
    const answer = session.rows.get(person.id)?.answer ?? null;
    this.#store(session, { participantId: person.id, envelope, answer, receivedAt: at });
  }

  #store(session: Session, state: StoredState): void {
    session.rows.set(state.participantId, state);
    if (session === this.#session) this.#push({ type: "state", state });
  }

  #end(session: Session): void {
    for (const timer of session.timers) clearTimeout(timer);
    this.#session = null;
    this.#push({ type: "ended" });
  }

  #push(message: LiveMessage): void {
    for (const send of this.#sockets) send(message);
  }
}

async function newcomer(session: Session, name: string): Promise<Person> {
  const { id, keys, publicKey } = await newIdentity(false);
  const key = await sharedKey(keys.privateKey, session.publicKey, session.id, "to-trainer");
  return { id, name, publicKey, key, seq: 0, last: NOTHING };
}
