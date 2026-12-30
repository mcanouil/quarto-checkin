// The calls to a running relay that the check and the load run share.
import { hashToken, newIdentity, newToken } from "../src/shared/crypto";
import { type ErrorCode, LIVE_PROTOCOL, type LiveMessage, PROTOCOL_VERSION } from "../src/shared/protocol";

const TIMEOUT = 20_000;

/** A refusal from the relay, or an answer that did not come from a relay (`code` is null). */
export class RelayFailure extends Error {
  constructor(
    readonly code: ErrorCode | null,
    message: string,
  ) {
    super(message);
  }
}

export interface Person {
  id: string;
  publicKey: string;
  token: string;
}

/** Whether the address is HTTPS, or HTTP on this computer. No other address gets the owner secret. */
export function isSafeAddress(address: string): boolean {
  const url = URL.parse(address);
  if (url === null) return false;
  return url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost");
}

/** Ends the command when the address is not safe for the owner secret and the tokens. */
export function requireSafeAddress(address: string): void {
  if (isSafeAddress(address)) return;
  console.error("The address must use HTTPS, so that nobody reads the owner secret on the way. Only http://localhost can use HTTP.");
  process.exit(2);
}

export async function call<T>(base: string, method: string, path: string, token?: string, body?: unknown): Promise<T> {
  const response = await fetch(new URL(path, base), {
    method,
    headers: {
      "x-checkin-version": String(PROTOCOL_VERSION),
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const reply = await response.json().catch(() => null);
  if (response.ok && reply !== null) return reply as T;
  if (reply?.relay === "checkin") throw new RelayFailure(reply.code, reply.message);
  throw new RelayFailure(null, `The address answered ${response.status}, but not as a relay. Check the address.`);
}

/** A key pair with its ID and a new token. The private key stays in `keys`. */
export async function newPerson(): Promise<Person & { keys: CryptoKeyPair }> {
  return { ...(await newIdentity(true)), token: newToken() };
}

export async function startSession(base: string, secret: string, publicKey: string, trainerToken: string) {
  return call<{ sessionId: string; expiresAt: number }>(base, "POST", "/v1/sessions", secret, {
    publicKey,
    trainerTokenHash: await hashToken(trainerToken),
    expiresAfter: 72,
  });
}

/** Opens the socket of the trainer, and resolves when the relay says `ready`. */
export function openLive(
  base: string,
  sessionId: string,
  token: string,
  received: (message: LiveMessage) => void,
): Promise<WebSocket> {
  const url = new URL(`/v1/sessions/${sessionId}/live?version=${PROTOCOL_VERSION}`, base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url, [LIVE_PROTOCOL, token]);
  return new Promise((resolve, reject) => {
    const fail = (reason: string) => {
      clearTimeout(timer);
      socket.close();
      reject(new RelayFailure(null, reason));
    };
    const timer = setTimeout(() => fail("The socket did not get ready in time."), TIMEOUT);
    socket.onerror = () => fail("The socket did not open. If the relay is older than this command, deploy it again.");
    socket.onclose = (event) => fail(`The relay closed the socket with code ${event.code}.`);
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as LiveMessage;
      if (message.type !== "ready") return received(message);
      clearTimeout(timer);
      resolve(socket);
    };
  });
}
