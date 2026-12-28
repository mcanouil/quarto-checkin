// One Durable Object for each session. It checks the rights, then uses the store.
import { DurableObject } from "cloudflare:workers";
import { hashToken } from "../../src/shared/crypto";
import type { Envelope, ErrorCode, LiveMessage, StoredState } from "../../src/shared/protocol";
import { Refusal, sameHash, SessionStore, unauthorised } from "./store";

/** A token, or its hash, in base64url without padding. */
export const TOKEN = /^[\w-]{43}$/;

const TOKEN_WAIT = 5000;
const CLOSED_NORMALLY = 1000;
const CLOSED_UNAUTHORISED = 4401;

export interface Env {
  SESSIONS: DurableObjectNamespace<Session>;
  OWNER_SECRET: string;
  /** Web origins, with a comma or a space between them. */
  ALLOWED_ORIGINS: string;
  REGION: "eu" | "none";
}

/** An error does not keep its class between the object and the Worker, so the object returns it. */
export type Result<T> = { value: T } | { code: ErrorCode; message: string };

export type Info = NonNullable<ReturnType<SessionStore["info"]>>;

export async function attempt<T>(work: () => T | Promise<T>): Promise<Result<T>> {
  try {
    return { value: await work() };
  } catch (error) {
    if (error instanceof Refusal) return { code: error.code, message: error.message };
    // The error itself can hold an ID or content, so it goes nowhere.
    return { code: "server-error", message: "The relay failed. Try again." };
  }
}

/** What a socket keeps while the object sleeps. */
interface Attachment {
  authorised: boolean;
  connectedAt: number;
}

function readToken(message: string | ArrayBuffer): string | null {
  if (typeof message !== "string") return null;
  try {
    const token: unknown = JSON.parse(message)?.token;
    return typeof token === "string" && TOKEN.test(token) ? token : null;
  } catch {
    return null;
  }
}

export class Session extends DurableObject<Env> {
  readonly #store = new SessionStore(this.ctx.storage, () => Date.now());

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // The runtime answers a ping by itself, so the object can stay asleep.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** Opens the socket of the trainer page. The Worker has checked the request. */
  override fetch(): Response {
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ authorised: false, connectedAt: Date.now() } satisfies Attachment);
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const attachment: Attachment = socket.deserializeAttachment();
    if (attachment.authorised) return;
    const token = readToken(message);
    if (token === null || !this.#store.isTrainer(await hashToken(token))) {
      socket.close(CLOSED_UNAUTHORISED, "The token is missing or wrong.");
      return;
    }
    socket.serializeAttachment({ ...attachment, authorised: true } satisfies Attachment);
    this.#push(socket, { type: "ready", now: Date.now() });
  }

  create(a: { publicKey: string; trainerTokenHash: string; expiresAt: number }): Promise<Result<void>> {
    return attempt(() => this.#store.create(a));
  }

  info(): Promise<Result<Info>> {
    return attempt(() => this.#open());
  }

  putState(
    participantId: string,
    tokenHash: string,
    envelope: Envelope,
  ): Promise<Result<{ answer: Envelope | null; expiresAt: number }>> {
    return attempt(() => {
      const { expiresAt } = this.#open();
      const state = this.#store.putState(participantId, tokenHash, envelope);
      this.#broadcast({ type: "state", state });
      return { answer: state.answer, expiresAt };
    });
  }

  answer(
    participantId: string,
    tokenHash: string,
  ): Promise<Result<{ answer: Envelope | null; expiresAt: number }>> {
    return attempt(() => {
      const { expiresAt } = this.#open();
      return { answer: this.#store.answer(participantId, tokenHash), expiresAt };
    });
  }

  putAnswer(participantId: string, tokenHash: string, envelope: Envelope): Promise<Result<void>> {
    return attempt(() => {
      const { publicKey } = this.#openForTrainer(tokenHash);
      if (envelope.publicKey !== publicKey) {
        throw new Refusal("bad-request", "An answer must carry the public key of the session.");
      }
      this.#broadcast({ type: "state", state: this.#store.putAnswer(participantId, envelope) });
    });
  }

  states(
    tokenHash: string,
  ): Promise<Result<{ now: number; joining: boolean; expiresAt: number; states: StoredState[] }>> {
    return attempt(() => {
      const { joining, expiresAt } = this.#openForTrainer(tokenHash);
      return { now: Date.now(), joining, expiresAt, states: this.#store.states() };
    });
  }

  remove(participantId: string, tokenHash: string): Promise<Result<void>> {
    return attempt(() => {
      this.#open();
      const byTrainer = this.#store.isTrainer(tokenHash);
      if (!byTrainer) {
        const held = this.#store.tokenHashOf(participantId);
        // A participant can ask again when the first reply got lost.
        if (held === null) return;
        if (!sameHash(held, tokenHash)) throw unauthorised();
      }
      this.#store.remove(participantId, byTrainer);
      this.#broadcast({ type: "removed", participantId });
    });
  }

  setJoining(tokenHash: string, open: boolean): Promise<Result<void>> {
    return attempt(() => {
      this.#openForTrainer(tokenHash);
      this.#store.setJoining(open);
      this.#broadcast({ type: "session", joining: open });
    });
  }

  end(tokenHash: string): Promise<Result<void>> {
    return attempt(async () => {
      this.#openForTrainer(tokenHash);
      await this.#finish();
    });
  }

  override async alarm(): Promise<void> {
    await this.#finish();
  }

  async #finish(): Promise<void> {
    await this.#store.destroy();
    this.#broadcast({ type: "ended" });
    for (const socket of this.ctx.getWebSockets()) socket.close(CLOSED_NORMALLY, "The session is over.");
  }

  #broadcast(message: LiveMessage): void {
    // The one alarm of the object belongs to the expiry, so a late socket closes here and not on time.
    const latest = Date.now() - TOKEN_WAIT;
    for (const socket of this.ctx.getWebSockets()) {
      const { authorised, connectedAt }: Attachment = socket.deserializeAttachment();
      if (authorised) this.#push(socket, message);
      else if (connectedAt <= latest) socket.close(CLOSED_UNAUTHORISED, "The token did not arrive in time.");
    }
  }

  #push(socket: WebSocket, message: LiveMessage): void {
    try {
      socket.send(JSON.stringify(message));
    } catch {
      // The socket is closing. The change is stored, and the page asks for the states after a close.
    }
  }

  #open(): Info {
    const info = this.#store.info();
    if (info === null) throw new Refusal("not-found", "The session is over, or it never existed.");
    return info;
  }

  #openForTrainer(tokenHash: string): Info {
    const info = this.#open();
    if (!this.#store.isTrainer(tokenHash)) throw unauthorised();
    return info;
  }
}
