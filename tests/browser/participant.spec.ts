import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import type { CheckinApi } from "../../src/browser/main";
import type { Participant } from "../../src/browser/participant";
import { later, record, refuseStorage } from "./helpers";
import { newSession, RELAY } from "./trainer";

type Session = Awaited<ReturnType<typeof newSession>>;

let session: Session;

test.beforeEach(async ({ context }) => {
  session = await newSession();
  // The 15 seconds between two sends pass without waiting for them.
  await context.clock.install();
});

/** Calls one method of the engine of the page. */
function call(page: Page, method: "join" | "send" | "askHelp" | "setPaused" | "leave", argument?: unknown) {
  return page.evaluate(
    async ([name, value]) => {
      const { participant } = (window as unknown as { quartoCheckin: CheckinApi }).quartoCheckin;
      const engine = (await participant) as unknown as Record<string, (value: unknown) => Promise<void>>;
      await engine[name]!(value);
    },
    [method, argument] as const,
  );
}

const view = (page: Page) =>
  page.evaluate(async () => {
    const { participant } = (window as unknown as { quartoCheckin: CheckinApi }).quartoCheckin;
    return ((await participant) as Participant).view;
  });

const status = async (page: Page) => (await view(page)).status;

async function join(page: Page, path = "/setup.html") {
  await page.goto(session.joinLink(path));
  await call(page, "join", "Ada");
}

/** Lets the time of the pages pass until the only participant has this state. */
async function expectState(context: BrowserContext, expected: Record<string, unknown>) {
  await later(context, 5000, () => session.states()).toEqual([expect.objectContaining(expected)]);
}

test("the state follows a page change and a reload", async ({ context, page }) => {
  await join(page);
  await expectState(context, { name: "Ada", place: { title: "Setup", path: "/setup.html", heading: null } });
  await page.goto("/first.html");
  await expectState(context, { name: "Ada", place: { title: "First module", path: "/first.html", heading: null } });
  await page.reload();
  expect(await view(page)).toMatchObject({ status: "sharing", name: "Ada", region: "none" });
  await page.getByRole("checkbox", { name: "Render the page" }).check();
  await expectState(context, {
    progress: { modules: [{ title: "Course", opened: 2, total: 5 }], boxes: { ticked: 1, total: 2 } },
  });
});

test("the heading in view is part of the place", async ({ context, page }) => {
  await join(page, "/zq-path-marker.html");
  await expectState(context, {
    place: { title: "zq-title-marker", path: "/zq-path-marker.html", heading: "zq-heading-marker" },
  });
});

test("a heading that is hidden is not the place", async ({ context, page }) => {
  await join(page, "/hidden-headings.html");
  // The heading to name is now scrolled past, and every hidden one is above the upper third.
  await page.locator("#filler").evaluate((filler) => filler.scrollIntoView());
  await expect(page.getByRole("heading", { name: "Reached" })).not.toBeInViewport();
  await expectState(context, { place: expect.objectContaining({ heading: "Reached" }) });
});

test("there is no heading in the place when every heading is hidden", async ({ context, page }) => {
  await join(page, "/hidden-headings.html");
  await expectState(context, { place: expect.objectContaining({ heading: "Reached" }) });
  await page.addStyleTag({ content: "main h2 { visibility: hidden; }" });
  await page.locator("#filler").evaluate((filler) => filler.scrollIntoView());
  await expectState(context, { place: expect.objectContaining({ title: "Hidden headings", heading: null }) });
});

test("two tabs are one participant, and the tab used last gives the place", async ({ context, page }) => {
  await join(page);
  const other = await context.newPage();
  await other.goto("/setup.html");
  await page.getByRole("checkbox", { name: "Install Quarto" }).check();
  await expect(other.getByRole("checkbox", { name: "Install Quarto" })).toBeChecked();
  await other.getByRole("checkbox", { name: "Open the project folder" }).check();
  await expectState(context, { progress: expect.objectContaining({ boxes: { ticked: 2, total: 2 } }) });

  await other.goto("/second.html");
  await expectState(context, { place: expect.objectContaining({ title: "Second module" }) });
  await page.getByRole("checkbox", { name: "Install Quarto" }).uncheck();
  await expectState(context, {
    place: expect.objectContaining({ title: "Setup" }),
    progress: expect.objectContaining({ boxes: { ticked: 1, total: 2 } }),
  });
});

test("help is seen, then done", async ({ context, page }) => {
  await join(page);
  await call(page, "askHelp", "It fails");
  await expectState(context, { help: expect.anything(), messages: [expect.objectContaining({ text: "It fails" })] });
  const [state] = await session.states();
  const helpId = state!.help!.id;
  const messagesSeen = [state!.messages[0]!.id];

  const expectView = (expected: Record<string, unknown>) =>
    later(context, 5000, () => view(page)).toMatchObject(expected);
  await session.answer({ helpId, helpStatus: "seen", messagesSeen });
  await expectView({ help: "seen", messages: [{ seen: true }] });
  await session.answer({ helpId, helpStatus: "done", messagesSeen });
  await expectView({ help: "none" });
  await expectState(context, { help: null });
});

test("a page of a proxy in place of the relay deletes nothing", async ({ context, page }) => {
  await join(page);
  await context.route(`${RELAY}/**`, (route) =>
    route.fulfill({ status: 404, contentType: "text/html", body: "<h1>Sign in</h1>" }),
  );
  await call(page, "send", "It fails");
  await expect.poll(() => status(page)).toBe("offline");
  await page.reload();
  expect(await view(page)).toMatchObject({ name: "Ada", messages: [{ text: "It fails" }] });
  await context.unroute(`${RELAY}/**`);
  await expectState(context, { messages: [expect.objectContaining({ text: "It fails" })] });
});

test("the ticks stay after the session is over, and the name does not", async ({ page }) => {
  await join(page);
  await page.getByRole("checkbox", { name: "Install Quarto" }).check();
  await session.end();
  await call(page, "send", "It fails");
  await expect.poll(() => status(page)).toBe("over");
  await page.reload();
  expect(await view(page)).toMatchObject({ status: "over", name: "", messages: [] });
  await expect(page.getByRole("checkbox", { name: "Install Quarto" })).toBeChecked();
});

test("leaving removes the row", async ({ page }) => {
  await join(page);
  expect(await session.rows()).toHaveLength(1);
  await call(page, "leave");
  expect(await session.rows()).toEqual([]);
  expect(await status(page)).toBe("none");
});

test("there is no engine when the browser refuses to store", async ({ page }) => {
  await refuseStorage(page);
  await page.goto(session.joinLink("/setup.html"));
  const participant = await page.evaluate(
    () => (window as unknown as { quartoCheckin: CheckinApi }).quartoCheckin.participant,
  );
  expect(participant).toBeNull();
});

test("the relay receives nothing in clear", async ({ context, page }) => {
  const markers = {
    name: "zq-name-marker",
    message: "zq-message-marker",
    title: "zq-title-marker",
    path: "zq-path-marker",
    heading: "zq-heading-marker",
    module: "zq-module-marker",
  };
  const requests: Promise<string>[] = [];
  record(context, requests);

  await page.goto(session.joinLink(`/${markers.path}.html`));
  await page.evaluate((title) => {
    const { quartoCheckin } = window as unknown as { quartoCheckin: CheckinApi };
    const progress = { modules: [{ title, opened: 1, total: 2 }], boxes: { ticked: 0, total: 1 } };
    quartoCheckin.provide({ read: () => progress, subscribe: () => {} });
  }, markers.module);
  await call(page, "join", markers.name);
  await call(page, "askHelp", markers.message);
  // The trainer reads each marker, so they were all sent.
  await expect
    .poll(async () => {
      const text = JSON.stringify(await session.states());
      return Object.values(markers).filter((marker) => !text.includes(marker));
    })
    .toEqual([]);
  await context.clock.runFor(16_000);
  await call(page, "setPaused", true);
  await page.goto("/first.html");
  await call(page, "leave");

  const sent = await Promise.all(requests);
  for (const method of ["GET", "PUT", "DELETE"]) {
    expect(sent.some((request) => request.startsWith(method))).toBe(true);
  }
  expect(sent.filter((request) => Object.values(markers).some((marker) => request.includes(marker)))).toEqual([]);
});
