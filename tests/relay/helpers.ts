// The calls and the people that the tests of the relay share.
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, vi } from "vitest";
import worker from "../../relay/src/index";
import type { Env } from "../../relay/src/session";
import { CIPHERTEXT_LENGTHS, hashToken, newIdentity, newToken } from "../../src/shared/crypto";
import { type Envelope, type ErrorCode, PROTOCOL_VERSION } from "../../src/shared/protocol";

export const HOUR = 3_600_000;
export const ORIGIN = "https://course.example";

export interface Call {
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
  env?: Env;
}

/** Each call comes from a new address, unless `headers` gives one. */
export async function call(method: string, path: string, { token, body, headers, env: settings = env }: Call = {}) {
  const request = new Request(`https://relay.example${path}`, {
    method,
    headers: {
      "x-checkin-version": String(PROTOCOL_VERSION),
      "cf-connecting-ip": crypto.randomUUID(),
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const response = await worker.fetch(request as Parameters<typeof worker.fetch>[0], settings);
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, body: text === "" ? null : JSON.parse(text) };
}

export type Reply = Awaited<ReturnType<typeof call>>;

export function expectError(reply: Reply, code: ErrorCode) {
  expect(reply.body).toEqual({ relay: "checkin", code, message: expect.any(String) });
  expect(reply.status).toBeGreaterThanOrEqual(400);
}

export function expectOk(reply: Reply, body: unknown = {}) {
  expect(reply.body).toEqual(body);
  expect(reply.status).toBe(200);
}

export async function person() {
  const { publicKey, id } = await newIdentity(false);
  return { publicKey, id, token: newToken() };
}

export type Person = Awaited<ReturnType<typeof person>>;

export async function room(expiresAfter = 72) {
  const trainer = await person();
  const body = { publicKey: trainer.publicKey, trainerTokenHash: await hashToken(trainer.token), expiresAfter };
  const reply = await call("POST", "/v1/sessions", { token: env.OWNER_SECRET, body });
  expect(reply.status).toBe(200);
  const path = `/v1/sessions/${trainer.id}`;
  return { trainer, path, body, reply, stub: env.SESSIONS.get(env.SESSIONS.idFromName(trainer.id)) };
}

export type Room = Awaited<ReturnType<typeof room>>;

/** Of the shortest length that the extension makes. */
const SEALED = "A".repeat(CIPHERTEXT_LENGTHS[0]!);

export function envelope(participantId: string, publicKey: string, seq: number, ciphertext = SEALED): Envelope {
  return { version: 1, participantId, publicKey, seq, nonce: "AAAAAAAAAAAAAAAA", ciphertext };
}

export const pathOf = (at: Room, who: Person) => `${at.path}/participants/${who.id}`;

export function send(at: Room, who: Person, seq = 1, token = who.token) {
  return call("PUT", pathOf(at, who), { token, body: envelope(who.id, who.publicKey, seq) });
}

export function reply(at: Room, who: Person, seq: number, token = at.trainer.token) {
  const body = envelope(who.id, at.trainer.publicKey, seq);
  return call("PUT", `${pathOf(at, who)}/answer`, { token, body });
}

export async function joined(at: Room) {
  const who = await person();
  expect((await send(at, who)).status).toBe(200);
  return who;
}

export const states = (at: Room, token = at.trainer.token) => call("GET", `${at.path}/states`, { token });

/** The tables, the rows and the alarm that the object of a session holds. */
export function stored(at: Pick<Room, "stub">) {
  return runInDurableObject(at.stub, async (_, { storage }) => {
    const names = storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'")
      .toArray()
      .map(({ name }) => name);
    const rows = names.map((name) => storage.sql.exec(`SELECT * FROM ${name}`).toArray());
    return { tables: names, text: JSON.stringify(rows), alarm: await storage.getAlarm() };
  });
}

export function setClock(time: number) {
  vi.useFakeTimers({ toFake: ["Date"], now: time });
}
