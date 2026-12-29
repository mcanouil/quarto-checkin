import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, test, vi } from "vitest";
import worker from "../../relay/src/index";
import type { Env } from "../../relay/src/session";
import { newToken } from "../../src/shared/crypto";
import type { ErrorCode, LiveMessage } from "../../src/shared/protocol";
import {
  call,
  envelope,
  expectOk,
  HOUR,
  joined,
  ORIGIN,
  pathOf,
  reply,
  type Room,
  room,
  send,
  setClock,
  stored,
} from "./helpers";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Event = LiveMessage | { closed: number } | { text: string };

function ask(path: string, headers: Record<string, string> = {}, settings: Env = env) {
  const request = new Request(`https://relay.example${path}`, {
    headers: { upgrade: "websocket", origin: ORIGIN, ...headers },
  });
  return worker.fetch(request as Parameters<typeof worker.fetch>[0], settings);
}

/** Asks for a socket with the given subprotocols. */
const offer = (path: string, protocols: string, settings?: Env) =>
  ask(`${path}/live?version=1`, { "sec-websocket-protocol": protocols }, settings);

/** Opens a socket. `next()` gives each message, then the code of the close, in order. */
async function connect(at: Room) {
  const response = await offer(at.path, `checkin, ${at.trainer.token}`);
  expect(response.status).toBe(101);
  const socket = response.webSocket as WebSocket;
  const events: Event[] = [];
  const waiting: ((event: Event) => void)[] = [];
  const add = (event: Event) => {
    const first = waiting.shift();
    if (first) first(event);
    else events.push(event);
  };
  socket.addEventListener("message", ({ data }) => {
    const text = data as string;
    add(text.startsWith("{") ? JSON.parse(text) : { text });
  });
  socket.addEventListener("close", ({ code }) => add({ closed: code }));
  socket.accept();
  const next = () => {
    const event = events.shift();
    return event ? Promise.resolve(event) : new Promise<Event>((resolve) => waiting.push(resolve));
  };
  return { response, socket, next };
}

async function watching(at: Room) {
  const live = await connect(at);
  expect(await live.next()).toEqual({ type: "ready", now: expect.any(Number) });
  return live;
}

async function expectRefused(response: Response, code: ErrorCode, status: number) {
  expect(response.webSocket).toBeNull();
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ relay: "checkin", code });
}

const openSockets = (at: Room) => runInDurableObject(at.stub, (_, state) => state.getWebSockets().length);

/** The settings of the relay, with a list of the calls that reach an object. */
function counted() {
  const calls: string[] = [];
  const watched = (stub: object) =>
    new Proxy(stub, {
      get(target, name) {
        const method = Reflect.get(target, name);
        return (...values: unknown[]) => {
          calls.push(String(name));
          return Reflect.apply(method, target, values);
        };
      },
    });
  const SESSIONS = {
    idFromName: (name: string) => env.SESSIONS.idFromName(name),
    get: (id: DurableObjectId) => watched(env.SESSIONS.get(id)),
  } as unknown as Env["SESSIONS"];
  return { calls, settings: { ...env, SESSIONS } };
}

describe("opening the socket", () => {
  test("the right token gets `ready`, and the reply does not hold the token", async () => {
    const now = Date.now();
    setClock(now);
    const at = await room();
    const live = await connect(at);
    expect(await live.next()).toEqual({ type: "ready", now });
    expect(live.response.headers.get("sec-websocket-protocol")).toBe("checkin");
    expect(JSON.stringify([...live.response.headers])).not.toContain(at.trainer.token);
  });

  test("sockets that send no token do not stay open", async () => {
    const now = Date.now();
    setClock(now);
    const at = await room();
    const responses = [];
    for (let count = 0; count < 50; count++) responses.push(await ask(`${at.path}/live?version=1`));
    setClock(now + HOUR);
    expect(await openSockets(at)).toBe(0);
    for (const response of responses) await expectRefused(response, "unauthorised", 401);
  });

  test.each<[string, (token: string) => string]>([
    ["the name alone", () => "checkin"],
    ["the token alone", (token) => token],
    ["the token first", (token) => `${token}, checkin`],
    ["a third value", (token) => `checkin, ${token}, other`],
    ["the name twice", () => "checkin, checkin"],
    ["the token twice", (token) => `checkin, ${token}, ${token}`],
    ["another name", (token) => `other, ${token}`],
    ["a value that is not a token", () => "checkin, short"],
  ])("%s is refused before the object", async (_, protocols) => {
    const at = await room();
    const { calls, settings } = counted();
    await expectRefused(await offer(at.path, protocols(at.trainer.token), settings), "unauthorised", 401);
    expect(calls).toEqual([]);
  });

  test("a wrong token opens no socket", async () => {
    const at = await room();
    const who = await joined(at);
    for (const token of [newToken(), who.token]) {
      const { calls, settings } = counted();
      await expectRefused(await offer(at.path, `checkin, ${token}`, settings), "unauthorised", 401);
      expect(calls).toEqual(["fetch"]);
    }
    expect(await openSockets(at)).toBe(0);
  });

  test("the right token calls the object once", async () => {
    const at = await room();
    const { calls, settings } = counted();
    expect((await offer(at.path, `checkin,${at.trainer.token}`, settings)).status).toBe(101);
    expect(calls).toEqual(["fetch"]);
  });

  test("an origin that is not allowed is refused", async () => {
    const at = await room();
    const response = await ask(`${at.path}/live?version=1`, { origin: "https://evil.example" });
    await expectRefused(response, "origin-refused", 403);
  });

  test("the address holds the version", async () => {
    const at = await room();
    await expectRefused(await ask(`${at.path}/live`), "bad-request", 400);
    await expectRefused(await ask(`${at.path}/live?version=2`), "version-mismatch", 400);
  });

  test("a request that is not for a socket is refused", async () => {
    const at = await room();
    await expectRefused(await ask(`${at.path}/live?version=1`, { upgrade: "" }), "bad-request", 400);
  });

  test("an unknown session has no socket", async () => {
    await expectRefused(await offer(`/v1/sessions/${"A".repeat(22)}`, `checkin, ${newToken()}`), "not-found", 404);
  });
});

describe("messages", () => {
  test("a state and an answer arrive as a state, on each socket", async () => {
    const now = Date.now();
    setClock(now);
    const at = await room();
    const sockets = [await watching(at), await watching(at)];
    const who = await joined(at);
    await reply(at, who, 7);
    const state = {
      participantId: who.id,
      envelope: envelope(who.id, who.publicKey, 1),
      answer: null,
      receivedAt: now,
    };
    const answer = envelope(who.id, at.trainer.publicKey, 7);
    for (const { next } of sockets) {
      expect(await next()).toEqual({ type: "state", state });
      expect(await next()).toEqual({ type: "state", state: { ...state, answer } });
    }
  });

  test("a refused state is not sent", async () => {
    const at = await room();
    const who = await joined(at);
    const live = await watching(at);
    await send(at, who, 1);
    await send(at, who, 2);
    expect(await live.next()).toMatchObject({ type: "state", state: { envelope: { seq: 2 } } });
  });

  test("leaving and removing arrive", async () => {
    const at = await room();
    const [ada, bob] = [await joined(at), await joined(at)];
    const live = await watching(at);
    await call("DELETE", pathOf(at, ada), { token: ada.token });
    await call("DELETE", pathOf(at, bob), { token: at.trainer.token });
    expect(await live.next()).toEqual({ type: "removed", participantId: ada.id });
    expect(await live.next()).toEqual({ type: "removed", participantId: bob.id });
  });

  test("closing and opening the session to new participants arrive", async () => {
    const at = await room();
    const live = await watching(at);
    for (const joining of [false, true]) {
      await call("PATCH", at.path, { token: at.trainer.token, body: { joining } });
      expect(await live.next()).toEqual({ type: "session", joining });
    }
  });

  test("a socket that closed does not stop the others", async () => {
    const at = await room();
    const [gone, live] = [await watching(at), await watching(at)];
    gone.socket.close(1000);
    const who = await joined(at);
    expect(await live.next()).toMatchObject({ type: "state", state: { participantId: who.id } });
  });

  test("a stray message does nothing", async () => {
    const at = await room();
    const live = await watching(at);
    live.socket.send(JSON.stringify({ token: newToken() }));
    live.socket.send(new Uint8Array([1, 2, 3]));
    const who = await joined(at);
    expect(await live.next()).toMatchObject({ type: "state", state: { participantId: who.id } });
    live.socket.send("ping");
    expect(await live.next()).toEqual({ text: "pong" });
  });

  test("a ping gets its reply", async () => {
    const live = await watching(await room());
    live.socket.send("ping");
    expect(await live.next()).toEqual({ text: "pong" });
  });
});

describe("the end", () => {
  test("ending the session arrives, then the socket closes", async () => {
    const at = await room();
    const live = await watching(at);
    await call("DELETE", at.path, { token: at.trainer.token });
    expect(await live.next()).toEqual({ type: "ended" });
    expect(await live.next()).toEqual({ closed: 1000 });
  });

  test("a socket that closed before the end does not stop it", async () => {
    const at = await room();
    const [gone, live] = [await watching(at), await watching(at)];
    gone.socket.close(1000);
    await joined(at);
    expectOk(await call("DELETE", at.path, { token: at.trainer.token }));
    for (const type of ["state", "ended"]) expect(await live.next()).toMatchObject({ type });
  });

  test("the expiry keeps its time, and arrives", async () => {
    const at = await room(1);
    const live = await watching(at);
    await joined(at);
    expect(await live.next()).toMatchObject({ type: "state" });
    const { expiresAt } = at.reply.body;
    expect((await stored(at)).alarm).toBe(expiresAt);
    setClock(expiresAt);
    expect(await runDurableObjectAlarm(at.stub)).toBe(true);
    expect(await live.next()).toEqual({ type: "ended" });
    expect(await live.next()).toEqual({ closed: 1000 });
    expect(await stored(at)).toMatchObject({ tables: [], alarm: null });
  });
});

describe("after the object slept", () => {
  test("a socket still gets each change and the reply to a ping", async () => {
    const at = await room();
    const live = await watching(at);
    await evictDurableObject(at.stub);
    const who = await joined(at);
    expect(await live.next()).toMatchObject({ type: "state", state: { participantId: who.id } });
    live.socket.send("ping");
    expect(await live.next()).toEqual({ text: "pong" });
  });
});
