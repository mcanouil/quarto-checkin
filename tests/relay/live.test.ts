import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { afterEach, describe, expect, test, vi } from "vitest";
import worker from "../../relay/src/index";
import { newToken } from "../../src/shared/crypto";
import type { ErrorCode, LiveMessage } from "../../src/shared/protocol";
import {
  call,
  envelope,
  expectOk,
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

function ask(path: string, headers: Record<string, string> = {}) {
  const request = new Request(`https://relay.example${path}`, {
    headers: { upgrade: "websocket", origin: ORIGIN, ...headers },
  });
  return worker.fetch(request as Parameters<typeof worker.fetch>[0], env);
}

/** Opens a socket. `next()` gives each message, then the code of the close, in order. */
async function connect(at: Room) {
  const response = await ask(`${at.path}/live?version=1`);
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
  return { socket, next };
}

async function watching(at: Room) {
  const live = await connect(at);
  live.socket.send(JSON.stringify({ token: at.trainer.token }));
  expect(await live.next()).toEqual({ type: "ready", now: expect.any(Number) });
  return live;
}

async function expectRefused(response: Response, code: ErrorCode) {
  expect(response.webSocket).toBeNull();
  expect(await response.json()).toMatchObject({ relay: "checkin", code });
}

describe("opening the socket", () => {
  test("a socket gets nothing before its token", async () => {
    const now = Date.now();
    setClock(now);
    const at = await room();
    const live = await connect(at);
    await joined(at);
    live.socket.send(JSON.stringify({ token: at.trainer.token }));
    expect(await live.next()).toEqual({ type: "ready", now });
  });

  test.each([
    ["another token", () => JSON.stringify({ token: newToken() })],
    ["a short token", () => JSON.stringify({ token: "short" })],
    ["no token", () => "{}"],
    ["null", () => "null"],
    ["text that is not JSON", () => "{"],
    ["bytes", () => new Uint8Array([1, 2, 3])],
  ])("%s closes the socket", async (_, message) => {
    const at = await room();
    const live = await connect(at);
    live.socket.send(message());
    expect(await live.next()).toEqual({ closed: 4401 });
  });

  test("the token of a participant closes the socket", async () => {
    const at = await room();
    const who = await joined(at);
    const live = await connect(at);
    live.socket.send(JSON.stringify({ token: who.token }));
    expect(await live.next()).toEqual({ closed: 4401 });
  });

  test("a socket without a token for 5 s closes at the next message, and does not get it", async () => {
    const now = Date.now();
    setClock(now);
    const at = await room();
    const live = await connect(at);
    setClock(now + 5000);
    await joined(at);
    expect(await live.next()).toEqual({ closed: 4401 });
  });

  test("an origin that is not allowed is refused", async () => {
    const at = await room();
    const response = await ask(`${at.path}/live?version=1`, { origin: "https://evil.example" });
    await expectRefused(response, "origin-refused");
  });

  test("the address holds the version", async () => {
    const at = await room();
    await expectRefused(await ask(`${at.path}/live`), "bad-request");
    await expectRefused(await ask(`${at.path}/live?version=2`), "version-mismatch");
  });

  test("a request that is not for a socket is refused", async () => {
    const at = await room();
    await expectRefused(await ask(`${at.path}/live?version=1`, { upgrade: "" }), "bad-request");
  });

  test("an unknown session has no socket", async () => {
    await expectRefused(await ask(`/v1/sessions/${"A".repeat(22)}/live?version=1`), "not-found");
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

  test("a ping gets its reply", async () => {
    const live = await watching(await room());
    live.socket.send("ping");
    expect(await live.next()).toEqual({ text: "pong" });
  });
});

describe("the end", () => {
  test("ending the session arrives, then the socket closes", async () => {
    const at = await room();
    const [live, silent] = [await watching(at), await connect(at)];
    await call("DELETE", at.path, { token: at.trainer.token });
    expect(await live.next()).toEqual({ type: "ended" });
    expect(await live.next()).toEqual({ closed: 1000 });
    expect(await silent.next()).toEqual({ closed: 1000 });
  });

  test("sockets that closed before the end do not stop it", async () => {
    const now = Date.now();
    setClock(now);
    const at = await room();
    const [gone, late, live] = [await watching(at), await connect(at), await watching(at)];
    gone.socket.close(1000);
    setClock(now + 5000);
    await joined(at);
    await joined(at);
    expectOk(await call("DELETE", at.path, { token: at.trainer.token }));
    expect(await late.next()).toEqual({ closed: 4401 });
    for (const type of ["state", "state", "ended"]) expect(await live.next()).toMatchObject({ type });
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
  test("a socket still has its rights, and one without a token still has none", async () => {
    const at = await room();
    const [live, silent] = [await watching(at), await connect(at)];
    await evictDurableObject(at.stub);
    const who = await joined(at);
    expect(await live.next()).toMatchObject({ type: "state", state: { participantId: who.id } });
    silent.socket.send(JSON.stringify({ token: at.trainer.token }));
    expect(await silent.next()).toMatchObject({ type: "ready" });
  });
});
