// The data of one session, in the SQLite storage of its Durable Object.
import { type Envelope, type ErrorCode, LIMITS, type StoredState } from "../../src/shared/protocol";

const MINUTE = 60_000;

/** New participants in the life of a session. A departure frees a place, but not a join. */
export const JOINS = 300;

/** An error for the client. The message tells what to do, and never holds a token, an ID or content. */
export class Refusal extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

type SessionRow = {
  public_key: string;
  trainer_token_hash: string;
  expires_at: number;
  joining: number;
  departed: number;
};

type ParticipantRow = {
  id: string;
  token_hash: string;
  seq: number;
  envelope: string;
  answer: string | null;
  received_at: number;
};

/** Compares in a time that does not depend on where the two values differ. */
export function sameHash(a: string, b: string): boolean {
  const [left, right] = [a, b].map((text) => new TextEncoder().encode(text)) as [Uint8Array, Uint8Array];
  return left.byteLength === right.byteLength && crypto.subtle.timingSafeEqual(left, right);
}

function toState(row: ParticipantRow): StoredState {
  return {
    participantId: row.id,
    envelope: JSON.parse(row.envelope),
    answer: row.answer === null ? null : JSON.parse(row.answer),
    receivedAt: row.received_at,
  };
}

export class SessionStore {
  // In memory only, so that a send writes one row.
  readonly #sends = new Map<string, number[]>();

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly now: () => number,
  ) {}

  create(a: { publicKey: string; trainerTokenHash: string; expiresAt: number }): void {
    if (this.#exists()) throw new Refusal("bad-request", "This session exists already. Start one with a new key.");
    const { sql } = this.storage;
    sql.exec(`
      CREATE TABLE session (
        public_key TEXT NOT NULL,
        trainer_token_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        joining INTEGER NOT NULL,
        departed INTEGER NOT NULL
      );
      CREATE TABLE participants (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL,
        seq INTEGER NOT NULL,
        envelope TEXT NOT NULL,
        answer TEXT,
        received_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE blocked (id TEXT PRIMARY KEY) WITHOUT ROWID;
    `);
    sql.exec("INSERT INTO session VALUES (?, ?, ?, 1, 0)", a.publicKey, a.trainerTokenHash, a.expiresAt);
    this.storage.setAlarm(a.expiresAt);
  }

  /** Null when the session is absent or expired. */
  info(): { publicKey: string; expiresAt: number; joining: boolean } | null {
    const row = this.#session();
    return row && { publicKey: row.public_key, expiresAt: row.expires_at, joining: row.joining === 1 };
  }

  isTrainer(tokenHash: string): boolean {
    const row = this.#session();
    return row !== null && sameHash(row.trainer_token_hash, tokenHash);
  }

  /** Null when the participant has no row. */
  tokenHashOf(participantId: string): string | null {
    return this.#participant(participantId)?.token_hash ?? null;
  }

  putState(participantId: string, tokenHash: string, envelope: Envelope): StoredState {
    this.#refuseBlocked(participantId);
    const known = this.#participant(participantId);
    if (known === null) this.#refuseNew();
    else if (!sameHash(known.token_hash, tokenHash)) throw unauthorised();

    this.#countSend(participantId);
    if (known !== null && envelope.seq <= known.seq) throw staleSeq();

    const receivedAt = this.now();
    this.storage.sql.exec(
      `INSERT INTO participants VALUES (?, ?, ?, ?, NULL, ?)
        ON CONFLICT (id) DO UPDATE SET
          seq = excluded.seq, envelope = excluded.envelope, received_at = excluded.received_at`,
      participantId,
      tokenHash,
      envelope.seq,
      JSON.stringify(envelope),
      receivedAt,
    );
    const answer = known?.answer ? JSON.parse(known.answer) : null;
    return { participantId, envelope, answer, receivedAt };
  }

  putAnswer(participantId: string, envelope: Envelope): StoredState {
    const row = this.#participant(participantId);
    // Not `not-found`: that code says that the session is over.
    if (row === null) throw new Refusal("bad-request", "This participant has left. Load the states again.");
    const state = toState(row);
    if (state.answer !== null && envelope.seq < state.answer.seq) throw staleSeq();
    const answer = JSON.stringify(envelope);
    this.storage.sql.exec("UPDATE participants SET answer = ? WHERE id = ?", answer, participantId);
    return { ...state, answer: envelope };
  }

  answer(participantId: string, tokenHash: string): Envelope | null {
    this.#refuseBlocked(participantId);
    const row = this.#participant(participantId);
    if (row === null || !sameHash(row.token_hash, tokenHash)) throw unauthorised();
    return row.answer === null ? null : JSON.parse(row.answer);
  }

  states(): StoredState[] {
    return this.storage.sql.exec<ParticipantRow>("SELECT * FROM participants").toArray().map(toState);
  }

  remove(participantId: string, block: boolean): void {
    const gone = this.storage.sql.exec("DELETE FROM participants WHERE id = ? RETURNING id", participantId).toArray();
    // Counted here and not at the join, so that a send writes one row.
    if (gone.length > 0) this.storage.sql.exec("UPDATE session SET departed = departed + 1");
    if (block) this.storage.sql.exec("INSERT OR IGNORE INTO blocked VALUES (?)", participantId);
    this.#sends.delete(participantId);
  }

  setJoining(open: boolean): void {
    this.storage.sql.exec("UPDATE session SET joining = ?", open ? 1 : 0);
  }

  /** Deletes the tables and the alarm. */
  async destroy(): Promise<void> {
    this.#sends.clear();
    await this.storage.deleteAll();
  }

  /** Tests for the tables without creating them, so that a request for an unknown session writes nothing. */
  #exists(): boolean {
    const query = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session'";
    return this.storage.sql.exec(query).toArray().length > 0;
  }

  #session(): SessionRow | null {
    if (!this.#exists()) return null;
    const row = this.storage.sql.exec<SessionRow>("SELECT * FROM session").one();
    return this.now() < row.expires_at ? row : null;
  }

  #participant(id: string): ParticipantRow | null {
    const rows = this.storage.sql.exec<ParticipantRow>("SELECT * FROM participants WHERE id = ?", id);
    return rows.toArray()[0] ?? null;
  }

  #refuseBlocked(id: string): void {
    if (this.storage.sql.exec("SELECT 1 FROM blocked WHERE id = ?", id).toArray().length > 0) {
      throw new Refusal("blocked", "The trainer removed this participant from the session.");
    }
  }

  #refuseNew(): void {
    const session = this.#session();
    if (session?.joining !== 1) {
      throw new Refusal("closed", "The session takes no new participants. Ask the trainer to open it.");
    }
    const { count } = this.storage.sql.exec<{ count: number }>("SELECT count(*) AS count FROM participants").one();
    if (count >= LIMITS.participants) {
      throw new Refusal("full", `The session is full, with ${LIMITS.participants} participants.`);
    }
    if (count + session.departed >= JOINS) {
      throw new Refusal("full", `The session reached its limit of ${JOINS} joins. Ask the trainer to start a new one.`);
    }
  }

  #countSend(id: string): void {
    const now = this.now();
    const recent = (this.#sends.get(id) ?? []).filter((time) => time > now - MINUTE);
    if (recent.length >= LIMITS.sendsPerMinute) {
      throw new Refusal("rate-limited", "Too many sends. Wait one minute, then send the latest state.");
    }
    this.#sends.set(id, [...recent, now]);
  }
}

export function unauthorised(): Refusal {
  return new Refusal("unauthorised", "The token is missing or wrong for this request.");
}

function staleSeq(): Refusal {
  return new Refusal("stale-seq", "The relay holds a newer version. Send again with a higher sequence number.");
}
