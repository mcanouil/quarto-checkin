// One Durable Object for each session. It checks the rights, then uses the store.
import { DurableObject } from "cloudflare:workers";
import type { Envelope, ErrorCode, StoredState } from "../../src/shared/protocol";
import { Refusal, SessionStore, unauthorised } from "./store";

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

export class Session extends DurableObject<Env> {
  readonly #store = new SessionStore(this.ctx.storage, () => Date.now());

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
      const { answer } = this.#store.putState(participantId, tokenHash, envelope);
      return { answer, expiresAt };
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
      this.#store.putAnswer(participantId, envelope);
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
      // A participant can ask again when the first reply got lost.
      if (!byTrainer && !this.#store.has(participantId)) return;
      if (!byTrainer && !this.#store.isParticipant(participantId, tokenHash)) throw unauthorised();
      this.#store.remove(participantId, byTrainer);
    });
  }

  setJoining(tokenHash: string, open: boolean): Promise<Result<void>> {
    return attempt(() => {
      this.#openForTrainer(tokenHash);
      this.#store.setJoining(open);
    });
  }

  end(tokenHash: string): Promise<Result<void>> {
    return attempt(async () => {
      this.#openForTrainer(tokenHash);
      await this.#store.destroy();
    });
  }

  override async alarm(): Promise<void> {
    await this.#store.destroy();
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
