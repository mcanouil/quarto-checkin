import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { bundle } from "./bundle";

type Modules = typeof import("../../src/browser/relay-client");
type TestWindow = Window & { checkinTest: Modules; events: unknown[]; stop: () => void };

let script: string;

test.beforeAll(async () => {
  script = await bundle("checkinTest", "browser/relay-client");
});

test("a request carries no referrer and no cookie", async ({ page }) => {
  const seen: Record<string, unknown>[] = [];
  // The page and the relay share this origin, where a browser sends both by default.
  const server = createServer((request, response) => {
    if (!request.url!.startsWith("/v1/")) {
      response.writeHead(200, { "content-type": "text/html", "set-cookie": "a=b" }).end("<title>Page</title>");
      return;
    }
    const { cookie, referer } = request.headers;
    seen.push({ path: request.url, cookie, referer, version: request.headers["x-checkin-version"] });
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
  try {
    const address = `http://localhost:${(server.address() as AddressInfo).port}`;
    await page.goto(`${address}/page`);
    await page.addScriptTag({ content: script });
    await page.evaluate(async (relay) => {
      // Proves that the browser would send them.
      await fetch("/v1/control");
      await (window as unknown as TestWindow).checkinTest.relayClient(relay).info();
    }, address);
    expect(seen).toEqual([
      { path: "/v1/control", cookie: "a=b", referer: `${address}/page`, version: undefined },
      { path: "/v1/info", cookie: undefined, referer: undefined, version: "1" },
    ]);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test.describe("live", () => {
  const events = (page: Page) => page.evaluate(() => (window as unknown as TestWindow).events);

  /** Opens the socket on a page with a clock that the test moves. */
  async function connect(page: Page, handler: (socket: WebSocketRoute) => void, before = () => {}) {
    await page.clock.install();
    await page.routeWebSocket(/\/live/, handler);
    await page.goto("/off.html");
    await page.addScriptTag({ content: script });
    await page.evaluate(before);
    await page.evaluate(() => {
      const target = window as unknown as TestWindow;
      target.events = [];
      target.stop = target.checkinTest.relayClient("https://relay.example").live("s", "token", {
        message: (message) => target.events.push(message),
        closed: () => target.events.push("closed"),
      });
    });
  }

  test("the token goes in the subprotocols, and never in the address or a message", async ({ page }) => {
    const opened: unknown[] = [];
    const received: unknown[] = [];
    await connect(page, (socket) => {
      opened.push([socket.url(), socket.protocols()]);
      socket.onMessage((message) => void received.push(message));
    });
    await expect
      .poll(() => opened)
      .toEqual([["wss://relay.example/v1/sessions/s/live?version=1", ["checkin", "token"]]]);
    await page.clock.runFor(15_000);
    expect(received).toEqual([]);
  });

  test("a relay from before the subprotocol is told as closed", async ({ page }) => {
    let upgrades = 0;
    const server = createServer();
    // It accepts each socket, and its reply names no subprotocol.
    server.on("upgrade", ({ headers }, socket) => {
      upgrades++;
      const accept = createHash("sha1")
        .update(`${headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.on("error", () => {});
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "localhost", resolve));
    try {
      const address = `http://localhost:${(server.address() as AddressInfo).port}`;
      await page.clock.install();
      await page.goto("/off.html");
      await page.addScriptTag({ content: script });
      const accepted = await page.evaluate(
        (url) =>
          new Promise((resolve) => {
            const socket = new WebSocket(url);
            socket.onopen = () => resolve(true);
            socket.onerror = () => resolve(false);
          }),
        address.replace("http", "ws"),
      );
      expect(accepted).toBe(true);
      await page.evaluate((relay) => {
        const target = window as unknown as TestWindow;
        target.events = [];
        target.checkinTest.relayClient(relay).live("s", "token", {
          message: (message) => target.events.push(message),
          closed: () => target.events.push("closed"),
        });
      }, address);
      await expect.poll(() => upgrades).toBe(2);
      // Firefox 162 and WebKit 27 open this socket, against the WHATWG standard. No `ready` arrives on it.
      await page.clock.runFor(21_000);
      await expect.poll(() => events(page)).toEqual(["closed"]);
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });

  test("messages arrive, and the answer to a ping does not", async ({ page }) => {
    await connect(page, (socket) => {
      socket.send(JSON.stringify({ type: "ready", now: 5 }));
      socket.send("pong");
      socket.send(JSON.stringify({ type: "session", joining: false }));
    });
    await expect.poll(() => events(page)).toEqual([
      { type: "ready", now: 5 },
      { type: "session", joining: false },
    ]);
  });

  test("a close is told once", async ({ page }) => {
    await connect(page, (socket) => {
      socket.close({ code: 1006 });
    });
    await expect.poll(() => events(page)).toEqual(["closed"]);
    await page.clock.runFor(120_000);
    expect(await events(page)).toEqual(["closed"]);
  });

  test("a close asked by the caller is not told, and nothing arrives after it", async ({ page }) => {
    let relay!: WebSocketRoute;
    let closed = false;
    await connect(page, (socket) => {
      relay = socket;
      socket.send(JSON.stringify({ type: "ready", now: 5 }));
      socket.onClose(() => {
        closed = true;
      });
    });
    await expect.poll(() => events(page)).toHaveLength(1);
    await page.evaluate(() => (window as unknown as TestWindow).stop());
    await expect.poll(() => closed).toBe(true);
    relay.send(JSON.stringify({ type: "ended" }));
    await page.clock.runFor(120_000);
    expect(await events(page)).toHaveLength(1);
  });

  test("a socket that never gets ready is closed", async ({ page }) => {
    await connect(page, () => {});
    await page.clock.runFor(10_000);
    expect(await events(page)).toEqual([]);
    await page.clock.runFor(15_000);
    expect(await events(page)).toEqual(["closed"]);
  });

  test("a socket that answers its pings stays open, and one that stops is closed", async ({ page }) => {
    let answers = true;
    let pings = 0;
    await connect(page, (socket) => {
      socket.send(JSON.stringify({ type: "ready", now: 5 }));
      socket.onMessage(() => {
        pings++;
        if (answers) socket.send("pong");
      });
    });
    await expect.poll(() => events(page)).toHaveLength(1);
    for (let count = 1; count <= 4; count++) {
      await page.clock.runFor(30_000);
      await expect.poll(() => pings).toBe(count);
      // The answer has reached the page once a later evaluation returns.
      await page.evaluate(() => {});
    }
    expect(await events(page)).toHaveLength(1);
    answers = false;
    await page.clock.runFor(60_000);
    await expect.poll(async () => (await events(page)).slice(1)).toEqual(["closed"]);
  });

  test("a socket that the browser refuses is told as closed", async ({ page }) => {
    const refuse = () => {
      window.WebSocket = class {
        constructor() {
          throw new DOMException("refused", "SecurityError");
        }
      } as unknown as typeof WebSocket;
    };
    await connect(page, () => {}, refuse);
    await expect.poll(() => events(page)).toEqual(["closed"]);
  });
});
