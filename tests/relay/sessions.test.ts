import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, test, vi } from "vitest";
import worker from "../../relay/src/index";
import type { Env } from "../../relay/src/session";
import { SessionStore } from "../../relay/src/store";
import { hashToken, idOf, newKeyPair, newToken, publicKeyText } from "../../src/shared/crypto";
import { type Envelope, type ErrorCode, LIMITS, PROTOCOL_VERSION } from "../../src/shared/protocol";

const HOUR = 3_600_000;
const ORIGIN = "https://course.example";

interface Call {
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
  env?: Env;
}

async function call(method: string, path: string, { token, body, headers, env: settings = env }: Call = {}) {
  const request = new Request(`https://relay.example${path}`, {
    method,
    headers: {
      "x-checkin-version": String(PROTOCOL_VERSION),
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const response = await worker.fetch(request, settings);
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, body: text === "" ? null : JSON.parse(text) };
}

type Reply = Awaited<ReturnType<typeof call>>;

function expectError(reply: Reply, code: ErrorCode) {
  expect(reply.body).toEqual({ relay: "checkin", code, message: expect.any(String) });
  expect(reply.status).toBeGreaterThanOrEqual(400);
}

function expectOk(reply: Reply, body: unknown = {}) {
  expect(reply.body).toEqual(body);
  expect(reply.status).toBe(200);
}

async function person() {
  const publicKey = await publicKeyText((await newKeyPair(false)).publicKey);
  return { publicKey, id: await idOf(publicKey), token: newToken() };
}

type Person = Awaited<ReturnType<typeof person>>;

async function room(expiresAfter = 72) {
  const trainer = await person();
  const body = { publicKey: trainer.publicKey, trainerTokenHash: await hashToken(trainer.token), expiresAfter };
  const reply = await call("POST", "/v1/sessions", { token: env.OWNER_SECRET, body });
  expect(reply.status).toBe(200);
  const path = `/v1/sessions/${trainer.id}`;
  return { trainer, path, body, reply, stub: env.SESSIONS.get(env.SESSIONS.idFromName(trainer.id)) };
}

type Room = Awaited<ReturnType<typeof room>>;

function envelope(participantId: string, publicKey: string, seq: number, ciphertext = "c2VhbGVk"): Envelope {
  return { version: 1, participantId, publicKey, seq, nonce: "AAAAAAAAAAAAAAAA", ciphertext };
}

const pathOf = (at: Room, who: Person) => `${at.path}/participants/${who.id}`;

function send(at: Room, who: Person, seq = 1, token = who.token) {
  return call("PUT", pathOf(at, who), { token, body: envelope(who.id, who.publicKey, seq) });
}

function reply(at: Room, who: Person, seq: number, token = at.trainer.token) {
  const body = envelope(who.id, at.trainer.publicKey, seq);
  return call("PUT", `${pathOf(at, who)}/answer`, { token, body });
}

async function joined(at: Room) {
  const who = await person();
  expect((await send(at, who)).status).toBe(200);
  return who;
}

const states = (at: Room, token = at.trainer.token) => call("GET", `${at.path}/states`, { token });

/** The tables, the rows and the alarm that the object of a session holds. */
function stored(at: Pick<Room, "stub">) {
  return runInDurableObject(at.stub, async (_, { storage }) => {
    const names = storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'")
      .toArray()
      .map(({ name }) => name);
    const rows = names.map((name) => storage.sql.exec(`SELECT * FROM ${name}`).toArray());
    return { tables: names, text: JSON.stringify(rows), alarm: await storage.getAlarm() };
  });
}

function setClock(time: number) {
  vi.useFakeTimers({ toFake: ["Date"], now: time });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("tells its version and its region", async () => {
  expectOk(await call("GET", "/v1/info"), { version: 1, region: "none" });
  const headers = { "x-checkin-version": "" };
  expectOk(await call("GET", "/v1/info", { headers }), { version: 1, region: "none" });
});

test.each(["eu", "EU", ""])("the region '%s' keeps the data in the EU", async (region) => {
  // The local runtime has no storage regions, so this one only records the request.
  const jurisdiction = vi.fn(() => env.SESSIONS);
  const { idFromName, get } = { idFromName: vi.fn(), get: vi.fn() };
  const settings = { ...env, REGION: region, SESSIONS: { jurisdiction, idFromName, get } } as unknown as Env;
  expect((await call("GET", "/v1/info", { env: settings })).body.region).toBe("eu");
  expectError(await call("GET", `/v1/sessions/${"A".repeat(22)}`, { env: settings }), "not-found");
  expect(jurisdiction).toHaveBeenCalledWith("eu");
  expect(idFromName).not.toHaveBeenCalled();
});

describe("starting a session", () => {
  test.each([["a missing", undefined], ["a wrong", "another-secret-of-32-characters-"]])(
    "%s owner secret creates nothing",
    async (_, token) => {
      const { publicKey, id } = await person();
      const body = { publicKey, trainerTokenHash: await hashToken("x"), expiresAfter: 72 };
      expectError(await call("POST", "/v1/sessions", { token, body }), "unauthorised");
      expect(await stored({ stub: env.SESSIONS.get(env.SESSIONS.idFromName(id)) })).toMatchObject({
        tables: [],
        alarm: null,
      });
    },
  );

  test.each(["", "x".repeat(23)])("refuses the configured secret '%s'", async (secret) => {
    const settings = { ...env, OWNER_SECRET: secret };
    expectError(await call("POST", "/v1/sessions", { token: secret, body: {}, env: settings }), "not-configured");
  });

  test("a session has the hash of its key as its ID", async () => {
    const now = Date.now();
    setClock(now);
    const at = await room(5);
    const expiresAt = now + 5 * HOUR;
    expect(at.reply.body).toEqual({ sessionId: at.trainer.id, expiresAt });
    expectOk(await call("GET", at.path), { publicKey: at.trainer.publicKey, expiresAt, joining: true });
    expect((await stored(at)).alarm).toBe(expiresAt);
  });

  test("the same key starts only one session", async () => {
    const at = await room();
    const who = await joined(at);
    expectError(await call("POST", "/v1/sessions", { token: env.OWNER_SECRET, body: at.body }), "bad-request");
    expect((await states(at)).body.states).toMatchObject([{ participantId: who.id }]);
  });

  test.each([0, 169, 1.5, "72", null])("refuses an expiry after %s hours", async (expiresAfter) => {
    const { publicKey } = await person();
    const body = { publicKey, trainerTokenHash: await hashToken("x"), expiresAfter };
    expectError(await call("POST", "/v1/sessions", { token: env.OWNER_SECRET, body }), "bad-request");
  });

  test.each(["publicKey", "trainerTokenHash"])("refuses a malformed %s", async (field) => {
    const { publicKey } = await person();
    const body = { publicKey, trainerTokenHash: await hashToken("x"), expiresAfter: 72, [field]: "short" };
    expectError(await call("POST", "/v1/sessions", { token: env.OWNER_SECRET, body }), "bad-request");
  });

  test("the storage holds the hashes of the tokens only", async () => {
    const at = await room();
    const who = await joined(at);
    const { text } = await stored(at);
    for (const { token } of [at.trainer, who]) {
      expect(text).toContain(await hashToken(token));
      expect(text).not.toContain(token);
    }
  });
});

describe("rights", () => {
  test("a participant ID must be the hash of the key", async () => {
    const at = await room();
    const [ada, bob] = [await person(), await person()];
    const wrongKey = envelope(ada.id, bob.publicKey, 1);
    expectError(await call("PUT", pathOf(at, ada), { token: ada.token, body: wrongKey }), "bad-request");
    const wrongPath = envelope(bob.id, bob.publicKey, 1);
    expectError(await call("PUT", pathOf(at, ada), { token: ada.token, body: wrongPath }), "bad-request");
    expect((await states(at)).body.states).toEqual([]);
  });

  test("an answer must carry the key of the session", async () => {
    const at = await room();
    const who = await joined(at);
    const body = envelope(who.id, who.publicKey, 1);
    expectError(await call("PUT", `${pathOf(at, who)}/answer`, { token: at.trainer.token, body }), "bad-request");
  });

  test("a known ID keeps its first token", async () => {
    const at = await room();
    const who = await joined(at);
    expectError(await send(at, who, 2, newToken()), "unauthorised");
    expectError(await call("GET", pathOf(at, who), { token: newToken() }), "unauthorised");
    expectError(await call("DELETE", pathOf(at, who), { token: newToken() }), "unauthorised");
    expect((await states(at)).body.states).toMatchObject([{ envelope: { seq: 1 } }]);
  });

  test("joining needs a full token", async () => {
    const at = await room();
    const who = await person();
    const body = envelope(who.id, who.publicKey, 1);
    expectError(await call("PUT", pathOf(at, who), { body }), "unauthorised");
    expectError(await call("PUT", pathOf(at, who), { token: "short", body }), "unauthorised");
  });

  test("a participant token gives no right of the trainer or of another participant", async () => {
    const at = await room();
    const [ada, bob] = [await joined(at), await joined(at)];
    const { token } = ada;
    expectError(await states(at, token), "unauthorised");
    expectError(await reply(at, ada, 1, token), "unauthorised");
    expectError(await call("GET", pathOf(at, bob), { token }), "unauthorised");
    expectError(await call("DELETE", pathOf(at, bob), { token }), "unauthorised");
    expectError(await call("PATCH", at.path, { token, body: { joining: false } }), "unauthorised");
    expectError(await call("DELETE", at.path, { token }), "unauthorised");
    expect((await states(at)).body).toMatchObject({ joining: true, states: [{ answer: null }, { answer: null }] });
  });

  test("the owner secret is not a trainer token", async () => {
    expectError(await states(await room(), env.OWNER_SECRET), "unauthorised");
  });
});

describe("states and answers", () => {
  test("the trainer reads the last state of each participant", async () => {
    const now = Date.now();
    setClock(now);
    const at = await room();
    const who = await joined(at);
    setClock(now + 1000);
    expectOk(await send(at, who, 2), { answer: null, expiresAt: now + 72 * HOUR });
    setClock(now + 2000);
    expectOk(await states(at), {
      now: now + 2000,
      joining: true,
      expiresAt: now + 72 * HOUR,
      states: [
        {
          participantId: who.id,
          envelope: envelope(who.id, who.publicKey, 2),
          answer: null,
          receivedAt: now + 1000,
        },
      ],
    });
  });

  test("an answer reaches its participant and stays after a new state", async () => {
    const at = await room();
    const [ada, bob] = [await joined(at), await joined(at)];
    expectOk(await reply(at, ada, 7));
    const answer = envelope(ada.id, at.trainer.publicKey, 7);
    expect((await call("GET", pathOf(at, ada), { token: ada.token })).body).toEqual({
      answer,
      expiresAt: at.reply.body.expiresAt,
    });
    expect((await send(at, ada, 2)).body.answer).toEqual(answer);
    expect((await call("GET", pathOf(at, bob), { token: bob.token })).body.answer).toBeNull();
  });

  test("an old state changes nothing", async () => {
    const at = await room();
    const who = await person();
    await send(at, who, 5);
    const before = (await states(at)).body.states;
    expectError(await send(at, who, 5), "stale-seq");
    expectError(await send(at, who, 4), "stale-seq");
    expect((await states(at)).body.states).toEqual(before);
  });

  test("an old answer changes nothing", async () => {
    const at = await room();
    const who = await joined(at);
    await reply(at, who, 5);
    expectError(await reply(at, who, 4), "stale-seq");
    expect((await states(at)).body.states).toMatchObject([{ answer: { seq: 5 } }]);
  });

  test("an answer to an unknown participant does not say that the session is over", async () => {
    expectError(await reply(await room(), await person(), 1), "bad-request");
  });

  test("unknown fields are not kept", async () => {
    const at = await room();
    const who = await person();
    const body = { ...envelope(who.id, who.publicKey, 1), name: "Ada" };
    expect((await call("PUT", pathOf(at, who), { token: who.token, body })).status).toBe(200);
    expect((await stored(at)).text).not.toContain("Ada");
  });

  test.each([
    ["not JSON", "{"],
    ["null", "null"],
    ["a negative seq", { seq: -1 }],
    ["a fractional seq", { seq: 1.5 }],
    ["a nonce that is not base64url", { nonce: "<script>" }],
    ["a ciphertext that is not base64url", { ciphertext: "a b" }],
    ["another version", { version: 2 }],
  ])("refuses %s", async (_, change) => {
    const at = await room();
    const who = await person();
    const body = typeof change === "string" ? change : { ...envelope(who.id, who.publicKey, 1), ...change };
    expectError(await call("PUT", pathOf(at, who), { token: who.token, body }), "bad-request");
  });

  test("one send writes one row", async () => {
    const at = await room();
    const who = await person();
    const written = await runInDurableObject(at.stub, (_, { storage }) => {
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      const exec = (query: string, ...values: unknown[]) => {
        const cursor = storage.sql.exec(query, ...values);
        cursors.push(cursor);
        return cursor;
      };
      const store = new SessionStore({ sql: { exec } } as unknown as DurableObjectStorage, Date.now);
      store.putState(who.id, "hash", envelope(who.id, who.publicKey, 1));
      store.putState(who.id, "hash", envelope(who.id, who.publicKey, 2));
      return cursors.reduce((total, { rowsWritten }) => total + rowsWritten, 0);
    });
    expect(written).toBe(2);
  });
});

describe("joining, leaving and removing", () => {
  test("participant 101 does not fit", async () => {
    const at = await room();
    const first = await joined(at);
    for (let count = 1; count < LIMITS.participants; count++) await joined(at);
    const late = await person();
    expectError(await send(at, late), "full");
    expect((await send(at, first, 2)).status).toBe(200);
    expectOk(await call("DELETE", pathOf(at, first), { token: first.token }));
    expect((await send(at, late)).status).toBe(200);
  });

  test("closed joining stops new participants only", async () => {
    const at = await room();
    const [known, late] = [await joined(at), await person()];
    const { token } = at.trainer;
    expectOk(await call("PATCH", at.path, { token, body: { joining: false } }));
    expect((await call("GET", at.path)).body.joining).toBe(false);
    expectError(await send(at, late), "closed");
    expect((await send(at, known, 2)).status).toBe(200);
    expectOk(await call("PATCH", at.path, { token, body: { joining: true } }));
    expect((await send(at, late)).status).toBe(200);
    expectError(await call("PATCH", at.path, { token, body: { joining: "no" } }), "bad-request");
  });

  test("a removed participant cannot come back", async () => {
    const at = await room();
    const who = await joined(at);
    expectOk(await call("DELETE", pathOf(at, who), { token: at.trainer.token }));
    expect((await states(at)).body.states).toEqual([]);
    expectError(await send(at, who, 2), "blocked");
    expectError(await send(at, who, 2, newToken()), "blocked");
    expectError(await call("GET", pathOf(at, who), { token: who.token }), "blocked");
  });

  test("a participant who left can come back, and can leave twice", async () => {
    const at = await room();
    const who = await joined(at);
    const leave = () => call("DELETE", pathOf(at, who), { token: who.token });
    expectOk(await leave());
    expect((await stored(at)).text).not.toContain(who.id);
    expectOk(await leave());
    expect((await send(at, who)).status).toBe(200);
  });
});

describe("limits", () => {
  test("a body above 96 KiB is too large", async () => {
    const at = await room();
    const who = await person();
    const size = LIMITS.requestBytes - JSON.stringify(envelope(who.id, who.publicKey, 1, "")).length;
    const body = (length: number) => envelope(who.id, who.publicKey, 1, "A".repeat(length));
    expectError(await call("PUT", pathOf(at, who), { token: who.token, body: body(size + 1) }), "too-large");
    expect((await call("PUT", pathOf(at, who), { token: who.token, body: body(size) })).status).toBe(200);
  });

  test("the 31st send in a minute waits, for that participant only", async () => {
    const now = Date.now();
    setClock(now);
    const at = await room();
    const [ada, bob] = [await person(), await person()];
    for (let seq = 1; seq <= LIMITS.sendsPerMinute; seq++) expect((await send(at, ada, seq)).status).toBe(200);
    expectError(await send(at, ada, 31), "rate-limited");
    expect((await send(at, bob)).status).toBe(200);
    setClock(now + 60_000);
    expect((await send(at, ada, 31)).status).toBe(200);
  });

  test("another person cannot use up the sends of a participant", async () => {
    const at = await room();
    const who = await joined(at);
    for (let count = 0; count < LIMITS.sendsPerMinute; count++) await send(at, who, 2, newToken());
    expect((await send(at, who, 2)).status).toBe(200);
  });
});

describe("the end", () => {
  async function expectOver(at: Room, who: Person) {
    const { token } = at.trainer;
    const over = await Promise.all([
      call("GET", at.path),
      send(at, who, 2),
      call("GET", pathOf(at, who), { token: who.token }),
      call("DELETE", pathOf(at, who), { token: who.token }),
      reply(at, who, 1),
      states(at),
      call("PATCH", at.path, { token, body: { joining: false } }),
      call("DELETE", at.path, { token }),
    ]);
    for (const reply of over) expectError(reply, "not-found");
  }

  test("nothing answers from the expiry on, and the alarm deletes everything", async () => {
    const at = await room(1);
    const who = await joined(at);
    setClock(at.reply.body.expiresAt - 1);
    expect((await states(at)).status).toBe(200);
    setClock(at.reply.body.expiresAt);
    await expectOver(at, who);
    expect((await stored(at)).tables).not.toEqual([]);
    expect(await runDurableObjectAlarm(at.stub)).toBe(true);
    expect(await stored(at)).toMatchObject({ tables: [], alarm: null });
    await expectOver(at, who);
  });

  test("ending the session deletes everything", async () => {
    const at = await room();
    const who = await joined(at);
    expectOk(await call("DELETE", at.path, { token: at.trainer.token }));
    expect(await stored(at)).toMatchObject({ tables: [], alarm: null });
    await expectOver(at, who);
  });

  test("a request for an unknown session writes nothing", async () => {
    const trainer = await person();
    const stub = env.SESSIONS.get(env.SESSIONS.idFromName(trainer.id));
    const at = { trainer, path: `/v1/sessions/${trainer.id}`, stub } as Room;
    await expectOver(at, await person());
    expect(await stored(at)).toMatchObject({ tables: [], alarm: null });
  });
});

describe("origins and versions", () => {
  const preflight = (origin: string) =>
    call("OPTIONS", "/v1/sessions", { headers: { origin, "access-control-request-method": "POST" } });

  test.each([ORIGIN, "https://other.example"])("%s is allowed", async (origin) => {
    const asked = await preflight(origin);
    expect(asked.status).toBe(204);
    expect(asked.headers.get("access-control-allow-origin")).toBe(origin);
    expect(asked.headers.get("access-control-allow-methods")).toContain("PATCH");
    expect(asked.headers.get("access-control-allow-headers")).toContain("x-checkin-version");
    const got = await call("GET", "/v1/info", { headers: { origin } });
    expect(got.headers.get("access-control-allow-origin")).toBe(origin);
    expect(got.headers.get("vary")).toBe("Origin");
  });

  test("an error is readable from an allowed origin", async () => {
    const got = await call("GET", `/v1/sessions/${"A".repeat(22)}`, { headers: { origin: ORIGIN } });
    expectError(got, "not-found");
    expect(got.headers.get("access-control-allow-origin")).toBe(ORIGIN);
  });

  test.each(["https://course.example.evil.example", "http://course.example", "null"])(
    "%s is refused",
    async (origin) => {
      for (const got of [await preflight(origin), await call("GET", "/v1/info", { headers: { origin } })]) {
        expectError(got, "origin-refused");
        expect(got.headers.get("access-control-allow-origin")).toBeNull();
      }
    },
  );

  test.each([
    ["0", "extension"],
    ["2", "relay"],
  ])("version %s names the side to update", async (version, side) => {
    const got = await call("GET", `/v1/sessions/${"A".repeat(22)}`, { headers: { "x-checkin-version": version } });
    expectError(got, "version-mismatch");
    expect(got.body.message).toContain(`Update the ${side}`);
  });

  test("a request that the relay does not know does not say that the session is over", async () => {
    expectError(await call("GET", "/v1/other"), "bad-request");
    expectError(await call("POST", "/v1/info"), "bad-request");
    expectError(await call("GET", "/v1/sessions/short"), "bad-request");
  });
});

test("a failure tells and logs nothing", async () => {
  const at = await room();
  const who = await joined(at);
  const methods = ["debug", "error", "info", "log", "warn"] as const;
  const logs = methods.map((method) => vi.spyOn(console, method));
  await runInDurableObject(at.stub, (_, { storage }) => void storage.sql.exec("DROP TABLE participants"));
  const got = await send(at, who, 2);
  expectError(got, "server-error");
  expect(got.status).toBe(500);
  for (const secret of [at.trainer.id, who.id, who.token, who.publicKey, "c2VhbGVk", "participants"]) {
    expect(got.text).not.toContain(secret);
  }
  for (const log of logs) expect(log).not.toHaveBeenCalled();
});
