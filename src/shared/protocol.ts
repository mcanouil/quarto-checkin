// The message format that the browser and the relay share.

export const PROTOCOL_VERSION = 1;

/** The subprotocol that the relay selects. The trainer page offers it before its token. */
export const LIVE_PROTOCOL = "checkin";

export const LIMITS = {
  name: 60,
  message: 2000,
  messages: 20,
  participants: 100,
  requestBytes: 98304,
  sendsPerMinute: 30,
  /** The longest session. */
  sessionHours: 168,
  /** The longest title, of a page or of a module, and heading. Longer ones are cut, as is a path. */
  title: 200,
  heading: 200,
  /** A path is percent-encoded, so one character can take 9. */
  path: 1000,
  modules: 100,
  /** The longest ID of a help request or of a message. */
  id: 64,
  buckets: [1024, 4096, 16384, 65536],
} as const;

export interface Place {
  title: string;
  path: string;
  heading: string | null;
}

export interface Message {
  id: string;
  text: string;
  sentAt: number;
  place: Place;
}

export interface Help {
  id: string;
  openedAt: number;
  place: Place;
}

export interface ModuleProgress {
  title: string;
  opened: number;
  total: number;
}

export interface Progress {
  modules: ModuleProgress[];
  boxes: { ticked: number; total: number };
}

export interface ParticipantState {
  name: string;
  sentAt: number;
  paused: boolean;
  place: Place | null;
  progress: Progress | null;
  help: Help | null;
  messages: Message[];
}

/** `helpId` is the request that the answer is for, so an old "done" never closes a new request. */
export interface Answer {
  helpId: string | null;
  helpStatus: "seen" | "done" | null;
  messagesSeen: string[];
  time: number;
}

/** In an answer, `publicKey` is the key of the trainer and `seq` equals `time`. */
export interface Envelope {
  version: 1;
  participantId: string;
  publicKey: string;
  seq: number;
  nonce: string;
  ciphertext: string;
}

/** What the relay holds for one participant. `receivedAt` is the time of the last state, on its clock. */
export interface StoredState {
  participantId: string;
  envelope: Envelope;
  answer: Envelope | null;
  receivedAt: number;
}

/** What the trainer's socket receives. */
export type LiveMessage =
  | { type: "ready"; now: number }
  | { type: "state"; state: StoredState }
  | { type: "removed"; participantId: string }
  | { type: "session"; joining: boolean }
  | { type: "ended" };

export type ErrorCode =
  | "bad-request"
  | "unauthorised"
  | "not-found"
  | "closed"
  | "full"
  | "blocked"
  | "stale-seq"
  | "too-large"
  | "rate-limited"
  | "origin-refused"
  | "version-mismatch"
  | "not-configured"
  | "server-error";

export interface RelayError {
  relay: "checkin";
  code: ErrorCode;
  message: string;
}
