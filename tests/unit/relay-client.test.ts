import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { type RelayClient, relayClient } from "../../src/browser/relay-client";
import type { Envelope, ErrorCode } from "../../src/shared/protocol";

interface Seen {
  method: string;
  path: string;
  version: string | undefined;
  authorization: string | undefined;
  body: unknown;
}

const stops: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

/** Starts a server that keeps each request and answers with `reply`. */
async function serve(reply: (response: ServerResponse, request: IncomingMessage) => void) {
  const seen: Seen[] = [];
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    seen.push({
      method: request.method!,
      path: request.url!,
      version: request.headers["x-checkin-version"] as string | undefined,
      authorization: request.headers.authorization,
      body: text === "" ? undefined : JSON.parse(text),
    });
    reply(response, request);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const stop = () =>
    new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  stops.push(stop);
  return { seen, stop, address: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const json = (body: unknown, status = 200) => (response: ServerResponse) => {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
};

const envelope: Envelope = { version: 1, participantId: "p", publicKey: "k", seq: 1, nonce: "n", ciphertext: "c" };

const calls: [string, (relay: RelayClient) => Promise<unknown>, Omit<Seen, "version">][] = [
  ["info", (r) => r.info(), { method: "GET", path: "/v1/info", authorization: undefined, body: undefined }],
  [
    "createSession",
    (r) => r.createSession("secret", { publicKey: "k", trainerTokenHash: "h", expiresAfter: 72 }),
    {
      method: "POST",
      path: "/v1/sessions",
      authorization: "Bearer secret",
      body: { publicKey: "k", trainerTokenHash: "h", expiresAfter: 72 },
    },
  ],
  ["session", (r) => r.session("s"), { method: "GET", path: "/v1/sessions/s", authorization: undefined, body: undefined }],
  [
    "putState",
    (r) => r.putState("s", "t", envelope),
    { method: "PUT", path: "/v1/sessions/s/participants/p", authorization: "Bearer t", body: envelope },
  ],
  [
    "answer",
    (r) => r.answer("s", "p", "t"),
    { method: "GET", path: "/v1/sessions/s/participants/p", authorization: "Bearer t", body: undefined },
  ],
  [
    "putAnswer",
    (r) => r.putAnswer("s", "p", "t", envelope),
    { method: "PUT", path: "/v1/sessions/s/participants/p/answer", authorization: "Bearer t", body: envelope },
  ],
  [
    "states",
    (r) => r.states("s", "t"),
    { method: "GET", path: "/v1/sessions/s/states", authorization: "Bearer t", body: undefined },
  ],
  [
    "setJoining",
    (r) => r.setJoining("s", "t", false),
    { method: "PATCH", path: "/v1/sessions/s", authorization: "Bearer t", body: { joining: false } },
  ],
  [
    "removeParticipant",
    (r) => r.removeParticipant("s", "p", "t"),
    { method: "DELETE", path: "/v1/sessions/s/participants/p", authorization: "Bearer t", body: undefined },
  ],
  [
    "endSession",
    (r) => r.endSession("s", "t"),
    { method: "DELETE", path: "/v1/sessions/s", authorization: "Bearer t", body: undefined },
  ],
];

describe("requests", () => {
  test.each(calls)("%s sends its request, with the version", async (_, call, expected) => {
    const { address, seen } = await serve(json({}));
    await call(relayClient(address));
    expect(seen).toEqual([{ ...expected, version: "1" }]);
  });

  test("a reply is given to the caller", async () => {
    const { address } = await serve(json({ version: 1, region: "eu" }));
    expect(await relayClient(address).info()).toEqual({ version: 1, region: "eu" });
  });

  test("a relay below a path keeps the path", async () => {
    const { address, seen } = await serve(json({}));
    await relayClient(`${address}/relay`).info();
    expect(seen[0]!.path).toBe("/relay/v1/info");
  });
});

describe("failures", () => {
  const codes: [ErrorCode, number][] = [
    ["not-found", 404],
    ["unauthorised", 401],
    ["stale-seq", 409],
    ["server-error", 500],
  ];
  test.each(codes)("the relay's %s keeps its code and its message", async (code, status) => {
    const { address } = await serve(json({ relay: "checkin", code, message: "What to do." }, status));
    await expect(relayClient(address).session("s")).rejects.toMatchObject({ code, message: "What to do." });
  });

  const others: [string, (response: ServerResponse) => void][] = [
    ["a 404 in HTML", (response) => response.writeHead(404, { "content-type": "text/html" }).end("<h1>No</h1>")],
    ["a 404 in JSON from something else", json({ code: "not-found", message: "No" }, 404)],
    ["a 404 with a JSON null", json(null, 404)],
    ["an error of the relay without a code", json({ relay: "checkin" }, 404)],
    ["a login page with status 200", (response) => response.writeHead(200).end("<form></form>")],
    ["a JSON value that is not an object", json("ok")],
    ["an empty reply", (response) => response.writeHead(204).end()],
    ["a reply that breaks off", (response) => response.writeHead(200, { "content-length": "50" }).write("{", () => response.destroy())],
  ];
  test.each(others)("%s is offline", async (_, reply) => {
    const { address } = await serve(reply);
    await expect(relayClient(address).session("s")).rejects.toMatchObject({ code: "offline" });
  });

  test("a redirect is offline, and the other host gets nothing", async () => {
    const other = await serve(json({}));
    const { address } = await serve((response) => response.writeHead(307, { location: other.address }).end());
    await expect(relayClient(address).putState("s", "t", envelope)).rejects.toMatchObject({ code: "offline" });
    expect(other.seen).toEqual([]);
  });

  test("a relay that never answers is offline", async () => {
    const { address } = await serve(() => {});
    await expect(relayClient(address, 50).info()).rejects.toMatchObject({ code: "offline" });
  });

  test("a relay that stops within its answer is offline", async () => {
    const { address } = await serve((response) => response.writeHead(200).write("{"));
    await expect(relayClient(address, 50).info()).rejects.toMatchObject({ code: "offline" });
  });

  test("a refused connection is offline", async () => {
    const { address, stop } = await serve(json({}));
    await stop();
    await expect(relayClient(address).info()).rejects.toMatchObject({ code: "offline" });
  });
});
