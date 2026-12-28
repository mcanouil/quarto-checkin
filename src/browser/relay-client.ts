// The calls to the relay. An answer that does not come from a relay counts as offline.
import {
  type Envelope,
  type ErrorCode,
  type LiveMessage,
  PROTOCOL_VERSION,
  type RelayError,
  type StoredState,
} from "../shared/protocol";

const TIMEOUT = 20_000;
const PING_EVERY = 30_000;

export class RelayFailure extends Error {
  override readonly name = "RelayFailure";
  /** The message of the relay says what to do. */
  constructor(
    readonly code: ErrorCode | "offline",
    message: string = code,
  ) {
    super(message);
  }
}

export interface RelayClient {
  info(): Promise<{ version: number; region: string }>;
  createSession(
    ownerSecret: string,
    a: { publicKey: string; trainerTokenHash: string; expiresAfter: number },
  ): Promise<{ sessionId: string; expiresAt: number }>;
  /** The caller checks that the hash of the public key is the session ID. */
  session(id: string): Promise<{ publicKey: string; expiresAt: number; joining: boolean }>;
  putState(id: string, token: string, envelope: Envelope): Promise<{ answer: Envelope | null; expiresAt: number }>;
  answer(id: string, participantId: string, token: string): Promise<{ answer: Envelope | null; expiresAt: number }>;
  putAnswer(id: string, participantId: string, token: string, envelope: Envelope): Promise<void>;
  states(
    id: string,
    token: string,
  ): Promise<{ now: number; joining: boolean; expiresAt: number; states: StoredState[] }>;
  setJoining(id: string, token: string, open: boolean): Promise<void>;
  removeParticipant(id: string, participantId: string, token: string): Promise<void>;
  endSession(id: string, token: string): Promise<void>;
  /**
   * Opens the socket. `closed` is called once, unless the caller stops the socket with the returned function.
   * Load the states after the `ready` message, so that no change is lost.
   */
  live(id: string, token: string, on: { message(m: LiveMessage): void; closed(): void }): () => void;
}

export function relayClient(relay: string, timeout = TIMEOUT): RelayClient {
  async function call<T>(method: string, path: string, token?: string, body?: unknown): Promise<T> {
    let ok: boolean;
    let reply: unknown;
    try {
      const response = await fetch(`${relay}/v1/${path}`, {
        method,
        headers: {
          "x-checkin-version": String(PROTOCOL_VERSION),
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: "no-store",
        credentials: "omit",
        // The relay never redirects, and no other host may get the request.
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(timeout),
      });
      ok = response.ok;
      reply = await response.json();
    } catch {
      throw new RelayFailure("offline");
    }
    if (typeof reply !== "object" || reply === null) throw new RelayFailure("offline");
    if (ok) return reply as T;
    const { relay: sender, code, message } = reply as Partial<RelayError>;
    if (sender !== "checkin" || code === undefined) throw new RelayFailure("offline");
    throw new RelayFailure(code, message);
  }

  return {
    info: () => call("GET", "info"),
    createSession: (ownerSecret, a) => call("POST", "sessions", ownerSecret, a),
    session: (id) => call("GET", `sessions/${id}`),
    putState: (id, token, envelope) =>
      call("PUT", `sessions/${id}/participants/${envelope.participantId}`, token, envelope),
    answer: (id, participantId, token) => call("GET", `sessions/${id}/participants/${participantId}`, token),
    putAnswer: (id, participantId, token, envelope) =>
      call("PUT", `sessions/${id}/participants/${participantId}/answer`, token, envelope),
    states: (id, token) => call("GET", `sessions/${id}/states`, token),
    setJoining: (id, token, open) => call("PATCH", `sessions/${id}`, token, { joining: open }),
    removeParticipant: (id, participantId, token) =>
      call("DELETE", `sessions/${id}/participants/${participantId}`, token),
    endSession: (id, token) => call("DELETE", `sessions/${id}`, token),

    live(id, token, on) {
      let socket: WebSocket | undefined;
      let stopped = false;
      const stop = () => {
        stopped = true;
        clearTimeout(readyTimer);
        clearInterval(pingTimer);
        socket?.close();
      };
      const lost = () => {
        if (stopped) return;
        stop();
        on.closed();
      };

      const readyTimer = setTimeout(lost, timeout);
      // A lost network does not close a socket, so a ping with no sign of life since the last one does.
      let alive = true;
      const pingTimer = setInterval(() => {
        if (!alive) return lost();
        alive = false;
        if (socket?.readyState === WebSocket.OPEN) socket.send("ping");
      }, PING_EVERY);

      try {
        // A page cannot set a header on a socket. http becomes ws, and https becomes wss.
        socket = new WebSocket(`${relay.replace(/^http/, "ws")}/v1/sessions/${id}/live?version=${PROTOCOL_VERSION}`);
      } catch {
        // Told later, so that the caller has the function that stops the socket first.
        queueMicrotask(lost);
        return stop;
      }
      const opened = socket;
      opened.onopen = () => opened.send(JSON.stringify({ token }));
      opened.onclose = lost;
      opened.onmessage = ({ data }) => {
        if (stopped) return;
        alive = true;
        if (data === "pong") return;
        const message = JSON.parse(String(data)) as LiveMessage;
        if (message.type === "ready") clearTimeout(readyTimer);
        on.message(message);
      };
      return stop;
    },
  };
}
