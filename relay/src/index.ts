// The entry point of the relay: it checks the origin, the version and the form of a request,
// then calls the object of the session.
import { CIPHERTEXT_LENGTHS, hashToken, idOf } from "../../src/shared/crypto";
import {
  type Envelope,
  type ErrorCode,
  LIMITS,
  LIVE_PROTOCOL,
  PROTOCOL_VERSION,
  type RelayError,
} from "../../src/shared/protocol";
import { attempt, type Env, type Result, type Session, TOKEN, TOKEN_HASH } from "./session";
import { Refusal, sameHash, unauthorised } from "./store";

export { Session } from "./session";

const HOUR = 3_600_000;
const SHORTEST_SECRET = 24;

const STATUS: Record<ErrorCode, number> = {
  "bad-request": 400,
  unauthorised: 401,
  "not-found": 404,
  closed: 409,
  full: 409,
  blocked: 403,
  "stale-seq": 409,
  "too-large": 413,
  "rate-limited": 429,
  "origin-refused": 403,
  "version-mismatch": 400,
  "not-configured": 503,
  "server-error": 500,
};

// base64url without padding, with the exact length of each kind of value.
const ID = /^[\w-]{22}$/;
const PUBLIC_KEY = /^[\w-]{87}$/;
const NONCE = /^[\w-]{16}$/;
const CONTENT = /^[\w-]+$/;

function badRequest(message: string): Refusal {
  return new Refusal("bad-request", message);
}

function isAllowed(origin: string, env: Env): boolean {
  return env.ALLOWED_ORIGINS.split(/[\s,]+/).some((entry) => {
    const url = URL.parse(entry);
    // The origin of any other scheme is the text "null", which many pages share.
    return url !== null && /^https?:$/.test(url.protocol) && url.origin === origin;
  });
}

function checkVersion(text: string | null): void {
  if (text === null || !/^\d+$/.test(text)) {
    throw badRequest("The version of the extension is missing or malformed.");
  }
  const version = Number(text);
  if (version === PROTOCOL_VERSION) return;
  const side = version < PROTOCOL_VERSION ? "extension" : "relay";
  throw new Refusal("version-mismatch", `The extension and the relay differ in version. Update the ${side}.`);
}

function bearer(request: Request): string {
  return /^Bearer (.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
}

function tokenHash(request: Request): Promise<string> {
  const token = bearer(request);
  if (!TOKEN.test(token)) throw unauthorised();
  return hashToken(token);
}

/** Reads the token that a page offers as a subprotocol, because it cannot set a header on a socket. */
function liveTokenHash(request: Request): Promise<string> {
  const offered = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((value) => value.trim());
  const [name, token = ""] = offered;
  if (offered.length !== 2 || name !== LIVE_PROTOCOL || !TOKEN.test(token)) throw unauthorised();
  return hashToken(token);
}

/** Reads no more than the limit, whatever length the request declares. */
async function readBody(request: Request): Promise<Record<string, unknown>> {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > LIMITS.requestBytes) {
      throw new Refusal("too-large", `A request can hold ${LIMITS.requestBytes} bytes. Delete a message, then send again.`);
    }
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(await new Blob(chunks).text());
  } catch {
    throw badRequest("The body is not JSON.");
  }
  if (typeof body !== "object" || body === null) throw badRequest("The body is not a JSON object.");
  return body as Record<string, unknown>;
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

/** Keeps the known fields only. */
async function readEnvelope(request: Request, expected: string): Promise<Envelope> {
  const { version, participantId, publicKey, seq, nonce, ciphertext } = await readBody(request);
  if (
    version !== PROTOCOL_VERSION ||
    participantId !== expected ||
    !matches(publicKey, PUBLIC_KEY) ||
    !Number.isSafeInteger(seq) ||
    (seq as number) < 0 ||
    !matches(nonce, NONCE) ||
    !matches(ciphertext, CONTENT) ||
    !CIPHERTEXT_LENGTHS.includes(ciphertext.length)
  ) {
    throw badRequest("The envelope is malformed, or it is for another participant.");
  }
  return { version, participantId: expected, publicKey, seq: seq as number, nonce, ciphertext };
}

/** Any value other than "none" keeps the data in the EU, so a typing error does not move it. */
function region(env: Env): Env["REGION"] {
  return env.REGION === "none" ? "none" : "eu";
}

function session(env: Env, id: string): DurableObjectStub<Session> {
  const namespace = region(env) === "none" ? env.SESSIONS : env.SESSIONS.jurisdiction("eu");
  return namespace.get(namespace.idFromName(id));
}

async function start(request: Request, env: Env) {
  const secret = env.OWNER_SECRET ?? "";
  if (secret.length < SHORTEST_SECRET) {
    throw new Refusal("not-configured", `Set OWNER_SECRET on the relay to at least ${SHORTEST_SECRET} characters.`);
  }
  // Counted before the secret is read, so that a guess over the limit learns nothing.
  const { success } = await env.START_LIMIT.limit({ key: request.headers.get("cf-connecting-ip") ?? "" });
  if (!success) throw new Refusal("rate-limited", "Too many tries to start a session. Wait one minute, then try again.");
  const [given, wanted] = await Promise.all([hashToken(bearer(request)), hashToken(secret)]);
  if (!sameHash(given, wanted)) throw new Refusal("unauthorised", "The owner secret is missing or wrong.");

  const { publicKey, trainerTokenHash, expiresAfter } = await readBody(request);
  if (!matches(publicKey, PUBLIC_KEY)) throw badRequest("The public key is malformed.");
  if (!matches(trainerTokenHash, TOKEN)) throw badRequest("The hash of the trainer token is malformed.");
  const hours = expiresAfter as number;
  if (!Number.isInteger(hours) || hours < 1 || hours > LIMITS.sessionHours) {
    throw badRequest(`The expiry must be a whole number of hours from 1 to ${LIMITS.sessionHours}.`);
  }
  const sessionId = await idOf(publicKey);
  const expiresAt = Date.now() + hours * HOUR;
  valueOf(await session(env, sessionId).create({ publicKey, trainerTokenHash, expiresAt }));
  return { sessionId, expiresAt };
}

function valueOf<T>(result: Result<T>): T {
  if ("code" in result) throw new Refusal(result.code, result.message);
  return result.value;
}

async function route(request: Request, env: Env): Promise<unknown> {
  const { method } = request;
  const { pathname, searchParams } = new URL(request.url);
  const [version, resource, id, group, participantId, answer, ...rest] = pathname.slice(1).split("/");
  const unknown = () => badRequest("The relay does not know this request.");
  if (version !== "v1" || rest.length > 0) throw unknown();
  if (resource === "info" && id === undefined && method === "GET") {
    return { version: PROTOCOL_VERSION, region: region(env) };
  }

  // A page cannot set a header on a socket.
  const live = group === "live" && participantId === undefined;
  checkVersion(live ? searchParams.get("version") : request.headers.get("x-checkin-version"));
  if (resource !== "sessions") throw unknown();
  if (id === undefined && method === "POST") return start(request, env);
  if (!matches(id, ID)) throw unknown();
  const target = session(env, id);

  if (group === undefined) {
    if (method === "GET") return valueOf(await target.info());
    if (method === "PATCH") {
      const hash = await tokenHash(request);
      const { joining } = await readBody(request);
      if (typeof joining !== "boolean") throw badRequest("The value of joining must be true or false.");
      return valueOf(await target.setJoining(hash, joining));
    }
    if (method === "DELETE") return valueOf(await target.end(await tokenHash(request)));
  }

  if (group === "states" && participantId === undefined && method === "GET") {
    return valueOf(await target.states(await tokenHash(request)));
  }

  if (live && method === "GET") {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      throw badRequest("This address answers to a WebSocket only.");
    }
    const headers = { upgrade: "websocket", [TOKEN_HASH]: await liveTokenHash(request) };
    const response = await target.fetch(request.url, { headers });
    return response.webSocket ? response : valueOf(await response.json<Result<never>>());
  }

  if (group === "participants" && matches(participantId, ID)) {
    if (answer === undefined) {
      if (method === "GET") return valueOf(await target.answer(participantId, await tokenHash(request)));
      if (method === "DELETE") return valueOf(await target.remove(participantId, await tokenHash(request)));
      if (method === "PUT") {
        const hash = await tokenHash(request);
        const envelope = await readEnvelope(request, participantId);
        if ((await idOf(envelope.publicKey)) !== participantId) {
          throw badRequest("The participant ID does not match the public key.");
        }
        return valueOf(await target.putState(participantId, hash, envelope));
      }
    }
    if (answer === "answer" && method === "PUT") {
      const hash = await tokenHash(request);
      return valueOf(await target.putAnswer(participantId, hash, await readEnvelope(request, participantId)));
    }
  }
  throw unknown();
}

export default {
  async fetch(request, env) {
    const headers = new Headers({ "cache-control": "no-store", vary: "Origin" });
    const result = await attempt(async () => {
      const origin = request.headers.get("origin");
      // A request with no origin does not come from a page, and its token alone decides.
      if (origin !== null) {
        if (!isAllowed(origin, env)) {
          throw new Refusal("origin-refused", "Add the origin of this website to ALLOWED_ORIGINS on the relay.");
        }
        headers.set("access-control-allow-origin", origin);
        if (request.method === "OPTIONS") {
          headers.set("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE");
          headers.set("access-control-allow-headers", "authorization, content-type, x-checkin-version");
          headers.set("access-control-max-age", "7200");
          return new Response(null, { status: 204, headers });
        }
      }
      const reply = await route(request, env);
      return reply instanceof Response ? reply : Response.json(reply ?? {}, { headers });
    });
    if ("value" in result) return result.value;
    const { code, message } = result;
    return Response.json({ relay: "checkin", code, message } satisfies RelayError, { status: STATUS[code], headers });
  },
} satisfies ExportedHandler<Env>;
