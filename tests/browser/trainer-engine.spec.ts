import { readFileSync } from "node:fs";
import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";
import type { CheckinApi } from "../../src/browser/main";
import type { Trainer, TrainerView } from "../../src/browser/trainer";
import { bundle } from "./bundle";
import { later } from "./helpers";
import { RELAY } from "./trainer";

type Modules = typeof import("../../src/browser/trainer") &
  typeof import("../../src/browser/relay-client") &
  typeof import("../../src/browser/store") &
  typeof import("../../src/browser/config") &
  typeof import("../../src/browser/clock");
type TestWindow = Window & { checkinTest: Modules; trainer: Trainer; quartoCheckin: CheckinApi };

let script: string;

test.beforeAll(async () => {
  script = await bundle(
    "checkinTest",
    "browser/trainer",
    "browser/relay-client",
    "browser/store",
    "browser/config",
    "browser/clock",
  );
});

const ownerSecret = () => /^OWNER_SECRET=(.+)$/m.exec(readFileSync("relay/.dev.vars", "utf8"))![1]!;

/** Opens the engine of the trainer on a page of the course. */
async function openTrainer(page: Page, address = "/setup.html") {
  await page.goto(address);
  await page.addScriptTag({ content: script });
  await page.evaluate(async () => {
    const target = window as unknown as TestWindow;
    const { openStore, readConfig, relayClient, siteRoot, startTrainer, systemClock } = target.checkinTest;
    const config = readConfig();
    target.trainer = await startTrainer({
      config,
      link: target.quartoCheckin.link,
      store: (await openStore(siteRoot()))!,
      relay: relayClient(config.relay),
      clock: systemClock,
      pageUrl: new URL(location.href),
    });
  });
}

const start = (page: Page) =>
  page.evaluate((secret) => (window as unknown as TestWindow).trainer.start(secret), ownerSecret());

const view = (page: Page): Promise<TrainerView> =>
  page.evaluate(() => (window as unknown as TestWindow).trainer.view);

const names = async (page: Page) => (await view(page)).people.map(({ name }) => name).sort();

function act(page: Page, method: "markSeen" | "markDone" | "markMessagesSeen" | "remove" | "setJoining" | "end", argument?: unknown) {
  return page.evaluate(
    async ([name, value]) => {
      const { trainer } = window as unknown as TestWindow;
      await (trainer[name] as (value: unknown) => Promise<void>)(value);
    },
    [method, argument] as const,
  );
}

function participate(page: Page, method: "join" | "send" | "askHelp" | "leave", argument?: string) {
  return page.evaluate(
    async ([name, value]) => {
      const engine = (await (window as unknown as TestWindow).quartoCheckin.participant)!;
      await (engine[name] as (value?: string) => Promise<void>)(value);
    },
    [method, argument] as const,
  );
}

const participantView = (page: Page) =>
  page.evaluate(async () => (await (window as unknown as TestWindow).quartoCheckin.participant)!.view);

/** A participant in another browser. */
async function join(browser: Browser, joinLink: string, name: string) {
  const context = await browser.newContext();
  // The 15 seconds between two questions for the answer pass without waiting for them.
  await context.clock.install();
  const page = await context.newPage();
  await page.goto(joinLink);
  await participate(page, "join", name);
  return page;
}

test("a full run, with a reload and an absence of the trainer", async ({ browser, page, context }) => {
  await openTrainer(page);
  const { joinLink } = await start(page);
  await expect.poll(async () => (await view(page)).status).toBe("live");

  const people: Page[] = [];
  for (const name of ["Ada", "Bob", "Cleo"]) people.push(await join(browser, joinLink, name));
  const [ada, bob, cleo] = people as [Page, Page, Page];
  await expect.poll(() => names(page)).toEqual(["Ada", "Bob", "Cleo"]);
  await participate(ada, "askHelp", "It fails");
  await expect
    .poll(async () => (await view(page)).people.find(({ name }) => name === "Ada"))
    .toMatchObject({ helpStatus: "waiting", state: { messages: [{ text: "It fails" }] } });
  const { id } = (await view(page)).people.find(({ name }) => name === "Ada")!;
  await act(page, "markSeen", id);

  await openTrainer(page);
  await expect.poll(async () => (await view(page)).status).toBe("live");
  expect((await view(page)).people.find(({ name }) => name === "Ada")).toMatchObject({ helpStatus: "seen" });

  await page.close();
  await participate(bob, "send", "Sent during the absence");
  await participate(cleo, "leave");
  const next = await context.newPage();
  await openTrainer(next);
  await expect.poll(() => names(next)).toEqual(["Ada", "Bob"]);
  expect((await view(next)).people.find(({ name }) => name === "Bob")).toMatchObject({
    state: { messages: [{ text: "Sent during the absence" }] },
    newMessages: [expect.any(String)],
  });

  await act(next, "end");
  expect(await view(next)).toMatchObject({ status: "over", people: [] });
  await openTrainer(next);
  expect((await view(next)).status).toBe("none");
  await participate(bob, "send", "Too late");
  await expect.poll(async () => (await participantView(bob)).status).toBe("over");
  for (const person of people) await person.context().close();
});

test("the trainer link opens the session in another browser", async ({ browser, page }) => {
  await openTrainer(page);
  const { joinLink, trainerLink } = await start(page);
  const ada = await join(browser, joinLink, "Ada");
  const other = await browser.newContext();
  const second = await other.newPage();
  await openTrainer(second, trainerLink);
  expect(new URL(second.url()).hash).toBe("");
  expect(await names(second)).toEqual(["Ada"]);
  await expect.poll(async () => (await view(second)).status).toBe("live");
  await act(page, "end");
  await expect.poll(async () => (await view(second)).status).toBe("over");
  await other.close();
  await ada.context().close();
});

/** Records every request to the relay, with its body and the messages of its sockets. */
function record(context: BrowserContext, sent: Promise<string>[]) {
  context.on("request", (request) => {
    if (!request.url().startsWith(RELAY)) return;
    const read = async () => {
      const headers = Object.entries(await request.allHeaders()).flat();
      const body = request.postData() ?? "";
      const values = body === "" ? [] : Object.values(JSON.parse(body) as Record<string, unknown>);
      // Encoded text is as clear as the text itself.
      const decoded = values.map((value) => Buffer.from(String(value), "base64url").toString("latin1"));
      return [request.method(), decodeURIComponent(request.url()), ...headers, body, ...decoded].join("\n");
    };
    sent.push(read());
  });
  context.on("page", (page) =>
    page.on("websocket", (socket) => {
      sent.push(Promise.resolve(`SOCKET\n${socket.url()}`));
      socket.on("framesent", ({ payload }) => sent.push(Promise.resolve(`FRAME\n${payload.toString()}`)));
    }),
  );
}

test("the relay receives nothing of the trainer in clear", async ({ browser }) => {
  const context = await browser.newContext({ baseURL: "http://localhost:4173" });
  const sent: Promise<string>[] = [];
  record(context, sent);
  const page = await context.newPage();
  await openTrainer(page);
  const { joinLink, trainerLink } = await start(page);
  const scalar = trainerLink.split(".").at(-1)!;
  await expect.poll(async () => (await view(page)).status).toBe("live");

  const ada = await join(browser, joinLink, "zq-name-marker");
  await participate(ada, "askHelp", "zq-message-marker");
  await expect.poll(async () => (await view(page)).people[0]?.state.messages.length).toBe(1);
  const person = (await view(page)).people[0]!;
  // What the answers hold.
  const markers = [
    scalar,
    Buffer.from(scalar, "base64url").toString("latin1"),
    person.state.help!.id,
    person.state.messages[0]!.id,
    "helpStatus",
    "messagesSeen",
    person.name,
    person.state.messages[0]!.text,
  ];
  await act(page, "markSeen", person.id);
  await act(page, "markMessagesSeen");
  await act(page, "markDone", person.id);
  // The participant reads the answer, so its content was sent.
  await later(ada, 5000, () => participantView(ada)).toMatchObject({ help: "none", messages: [{ seen: true }] });
  await act(page, "setJoining", false);
  await act(page, "remove", person.id);
  await act(page, "end");

  const requests = await Promise.all(sent);
  for (const kind of ["GET", "POST", "PUT", "PATCH", "DELETE", "SOCKET", "FRAME"]) {
    expect(requests.some((request) => request.startsWith(kind)), kind).toBe(true);
  }
  expect(requests.filter((request) => markers.some((marker) => request.includes(marker)))).toEqual([]);
  // The owner secret goes to the relay for the start only.
  expect(requests.filter((request) => request.includes(ownerSecret()))).toHaveLength(1);
  await ada.context().close();
  await context.close();
});
