import AxeBuilder from "@axe-core/playwright";
import { type Browser, expect, type Locator, type Page, test } from "@playwright/test";
import jsQR from "jsqr";
import { newToken } from "../../src/shared/crypto";
import { LIMITS, type ParticipantState } from "../../src/shared/protocol";
import { checkBox, checkControls } from "./checks";
import { later, pixelsOf, refuseStorage } from "./helpers";
import { newLinkedSession, ownerSecret, RELAY } from "./trainer";

const PAGES = ["/trainer.html", "/trainer-dashboard.html"];
const place = (title: string, heading: string | null = null) => ({ title, path: "/x.html", heading });
const progress = (opened: number, ticked = 0): ParticipantState["progress"] => ({
  modules: [
    { title: "One", opened: opened > 0 ? 1 : 0, total: 1 },
    { title: "Two", opened: opened > 1 ? 1 : 0, total: 1 },
  ],
  boxes: { ticked, total: 4 },
});
const help = (minutes: number) => ({ id: crypto.randomUUID(), openedAt: Date.now() - minutes * 60_000, place: place("Data import", "Exercise 3") });
const message = (text: string) => ({ id: crypto.randomUUID(), text, sentAt: Date.now(), place: place("Data import") });

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const requests = (page: Page) => page.getByRole("list", { name: /^Needs help/ }).getByRole("listitem");
const rows = (page: Page) => page.getByRole("table").getByRole("row").filter({ has: page.getByRole("cell") });
const names = (page: Page) => rows(page).getByRole("rowheader");
const announcer = (page: Page) => page.locator(".checkin-ui > [role=status]");
const joinView = (page: Page) => page.getByRole("dialog", { name: "Join the workshop", exact: true });
const sessionPanel = (page: Page) => page.getByRole("dialog", { name: "Session", exact: true });
const joinLinkIn = (page: Page) => joinView(page).locator(".checkin-join-link");

const secretField = (page: Page) => page.getByLabel("Owner secret", { exact: true });
const keepBox = (page: Page) => page.getByRole("checkbox", { name: "Keep the owner secret on this browser", exact: true });
const forget = (page: Page) => button(page, "Forget the owner secret on this browser");

async function start(page: Page, path = "/trainer.html", keep = false) {
  await page.goto(path);
  await secretField(page).fill(ownerSecret());
  if (keep) await keepBox(page).check();
  await button(page, "Start session").click();
  await expect(page.getByLabel("Trainer link")).toBeVisible();
}

async function readJoinLink(page: Page): Promise<string> {
  await button(page, "Show the join link").click();
  const link = await joinLinkIn(page).innerText();
  await joinView(page).getByRole("button", { name: "Close", exact: true }).click();
  await expect(joinView(page)).toBeHidden();
  return link;
}

async function startWithForm(page: Page, path = "/trainer.html") {
  await start(page, path);
  return { joinLink: await readJoinLink(page), trainerLink: await page.getByLabel("Trainer link").inputValue() };
}

async function openSessionPanel(page: Page) {
  await button(page, "Session").click();
  await expect(sessionPanel(page)).toBeVisible();
}

/** Reads the QR code from the pixels on the screen, as a phone does. */
async function readCode(page: Page, code: Locator): Promise<string | undefined> {
  const { data, width, height } = await pixelsOf(page, await code.screenshot());
  return jsQR(new Uint8ClampedArray(data), width, height)?.data;
}

async function openSession(page: Page, path = "/trainer.html") {
  const session = await newLinkedSession();
  await page.goto(session.trainerLink(path));
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  return session;
}

async function openSessionWithoutSocket(page: Page) {
  const session = await newLinkedSession();
  await page.goto(session.trainerLink("/trainer.html"));
  await expect(page.getByText("Not live, updated every 10 seconds", { exact: true })).toBeVisible();
}

async function participant(browser: Browser, joinLink: string, name: string) {
  const context = await browser.newContext();
  await context.clock.install();
  const page = await context.newPage();
  await page.goto(joinLink);
  const panel = page.getByRole("dialog");
  await panel.getByRole("textbox", { name: "Name" }).fill(name);
  await panel.getByRole("button", { name: "Join", exact: true }).click();
  await expect(panel.getByRole("button", { name: "Leave" })).toBeVisible();
  return { context, page, panel };
}

test("the key of a trainer link does not stay in the page", async ({ page }) => {
  await openSession(page);
  expect(await page.evaluate(() => window.quartoCheckin?.link)).toBeNull();
});

for (const path of PAGES) {
  test(`without a session, ${path} shows only the start form and asks the relay nothing`, async ({ page }) => {
    const asked: string[] = [];
    page.on("request", (request) => {
      if (request.url().startsWith(RELAY)) asked.push(request.url());
    });
    await page.clock.install();
    await page.goto(path);
    await expect(secretField(page)).toBeVisible();
    await expect(button(page, "Start session")).toBeVisible();
    await expect(page.getByRole("table")).toHaveCount(0);
    await expect(page.locator(".checkin-launcher")).toHaveCount(0);
    await page.clock.runFor(60_000);
    expect(asked).toEqual([]);
  });

  test(`both links show after the start on ${path}, and the trainer link only once`, async ({ page }) => {
    await page.addInitScript(() => {
      navigator.clipboard.writeText = async (text) => void (document.body.dataset.copied = text);
    });
    const { joinLink, trainerLink } = await startWithForm(page, path);
    expect(joinLink).toContain("#checkin=");
    expect(trainerLink).toContain("#checkin-trainer=");
    await expect(page.getByText("opens everything and cannot be shown again")).toBeVisible();
    await expect(page.getByText("The link also stays on the clipboard.")).toBeVisible();

    await button(page, "Copy trainer link").click();
    await expect(page.locator("body")).toHaveAttribute("data-copied", trainerLink);
    await button(page, "Show the join link").click();
    await button(page, "Copy the link").click();
    await expect(page.locator("body")).toHaveAttribute("data-copied", joinLink);
    await expect(joinView(page).getByRole("status")).toHaveText("Copied");
    await page.keyboard.press("Escape");
    await expect(joinView(page)).toBeHidden();
    await expect(button(page, "Show the join link")).toBeFocused();

    await button(page, "Hide the trainer link").click();
    await button(page, "Keep it shown").click();
    await expect(page.getByLabel("Trainer link")).toBeVisible();
    await button(page, "Hide the trainer link").click();
    await button(page, "Yes, hide it").click();
    await expect(page.getByLabel("Trainer link")).toHaveCount(0);
    await page.reload();
    await expect(page.getByText("Live", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Trainer link")).toHaveCount(0);
    expect(await readJoinLink(page)).toBe(joinLink);
  });
}

test("requests come first, the oldest at the top, and the participant sees the answers", async ({ browser, page }) => {
  const session = await openSession(page);
  await session.add({ name: "Dana", help: help(1) });
  const text = message("Error: object not found");
  await session.add({ name: "Bob", help: help(4), messages: [text] });
  await expect(requests(page)).toHaveCount(2);
  await expect(requests(page).first()).toContainText("Bob");
  await expect(requests(page).first()).toContainText("Exercise 3 · Data import");
  await expect(requests(page).first()).toContainText("4 min");
  await expect(requests(page).first()).toContainText("Error: object not found");
  await expect(requests(page).last()).toContainText("no message");
  const headings = await page.locator(".checkin-trainer h2").allTextContents();
  expect(headings.findIndex((h) => h.startsWith("Needs help"))).toBeLessThan(headings.indexOf("Everyone"));

  const link = await page.evaluate(() => location.href);
  const ada = await participant(browser, await readJoinLink(page), "Ada");
  expect(link).not.toContain("#");
  await ada.panel.getByRole("button", { name: "I need help" }).click();
  const request = requests(page).filter({ hasText: "Ada" });
  await request.getByRole("button", { name: "Seen" }).click();
  await later(ada.page, 5000, () => ada.page.locator(".checkin-launcher").textContent())
    .toContain("The trainer has seen your request");
  await request.getByRole("button", { name: "Done" }).click();
  await expect(request).toHaveCount(0);
  await later(ada.page, 5000, () => ada.panel.getByRole("button", { name: "I need help" }).count())
    .toBe(1);
  await ada.context.close();
});

test("the list sorts, and the choice stays after an update", async ({ page }) => {
  const session = await openSession(page);
  await session.add({ name: "Cleo", progress: progress(1) });
  const bob = await session.add({ name: "Bob", progress: progress(2) });
  await session.add({ name: "Ada", progress: progress(0) });
  await expect(names(page)).toHaveText(["Ada", "Cleo", "Bob"]);
  await expect(rows(page).filter({ hasText: "Cleo" })).toContainText("1 of 2");
  await expect(rows(page).filter({ hasText: "Cleo" })).toContainText("0 of 4");
  await page.getByLabel("Sort by").selectOption({ label: "name" });
  await expect(names(page)).toHaveText(["Ada", "Bob", "Cleo"]);
  await bob({ place: place("Moved") });
  await expect(rows(page).filter({ hasText: "Moved" })).toBeVisible();
  await expect(names(page)).toHaveText(["Ada", "Bob", "Cleo"]);
  await page.getByLabel("Sort by").selectOption({ label: "last change" });
  await expect(names(page).first()).toHaveText("Bob");
});

test("focus and scroll do not move when an update arrives", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 500 });
  const session = await openSession(page);
  const sends = [];
  for (let index = 10; index < 30; index++) sends.push(await session.add({ name: `P${index}` }));
  await expect(rows(page)).toHaveCount(20);
  await page.getByLabel("Sort by").selectOption({ label: "last change" });
  const remove = rows(page).filter({ hasText: "P15" }).getByRole("button", { name: "Remove" });
  await remove.focus();
  await remove.evaluate((element) => element.scrollIntoView({ block: "center" }));
  const top = () => remove.evaluate((element) => element.getBoundingClientRect().top);
  const before = await top();
  // This one moves to the top of the list, and a request appears above the list.
  await sends[19]!({ help: help(1) });
  await expect(requests(page)).toHaveCount(1);
  await sends[5]!({ place: place("Its own update") });
  await expect(rows(page).filter({ hasText: "Its own update" })).toBeVisible();
  await expect(remove).toBeFocused();
  expect(Math.abs((await top()) - before)).toBeLessThan(2);
});

test("tags, quiet and paused show as text, and the tab title counts the requests", async ({ page }) => {
  await page.route("**/states", async (route) => {
    const response = await route.fetch();
    const reply = await response.json();
    for (const state of reply.states) state.receivedAt -= 16 * 60_000;
    await route.fulfill({ response, json: reply });
  });
  const session = await newLinkedSession();
  await session.add({ name: "Alice" });
  await session.add({ name: "Alice", paused: true });
  await session.add({ name: "Bob", help: help(2) });
  await page.goto(session.trainerLink("/trainer.html"));
  await expect(rows(page)).toHaveCount(3);
  const alices = await names(page).filter({ hasText: "Alice" }).allTextContents();
  expect(new Set(alices).size).toBe(2);
  for (const alice of alices) expect(alice).toMatch(/^Alice · [\w-]{2,}$/);
  await expect(rows(page).filter({ hasText: "quiet" })).toHaveCount(2);
  await expect(rows(page).filter({ hasText: "paused" })).toHaveCount(1);
  await expect(page).toHaveTitle(/^\(1\) Trainer/);
  // Playwright reports a callback that still fetches at the end as a failure of the next test.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a new request is announced, and progress is not", async ({ page }) => {
  const session = await openSession(page);
  const ada = await session.add({ name: "Ada" });
  await expect(rows(page)).toHaveCount(1);
  await ada({ progress: progress(1) });
  await expect(rows(page)).toContainText("1 of 2");
  await expect(announcer(page)).toBeEmpty();
  await expect(announcer(page)).toHaveAttribute("role", "status");
  await ada({ help: help(0) });
  await expect(announcer(page)).toContainText("Ada needs help");
});

async function endSession(page: Page) {
  await openSessionPanel(page);
  await button(page, "End session").click();
  await button(page, "Yes, end the session").click();
  await expect(button(page, "Start session")).toBeVisible();
}

const databases = (page: Page) => page.evaluate(async () => (await indexedDB.databases()).map(({ name }) => name));

/** The records of the browser: the names of all of them, and those that are plain text. */
const records = (page: Page) =>
  page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("checkin:/");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const records = database.transaction("records").objectStore("records");
    const read = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve) => (request.onsuccess = () => resolve(request.result)));
    const [keys, values] = await Promise.all([read(records.getAllKeys()), read(records.getAll())]);
    database.close();
    return { keys, texts: values.filter((value) => typeof value === "string") };
  });

test("the owner secret is not kept by default, and a reload does not need it", async ({ page }) => {
  await page.goto("/trainer.html");
  await expect(keepBox(page)).not.toBeChecked();
  await expect(keepBox(page)).toHaveAccessibleDescription(/stays here unencrypted.*shared computer.*trainer link/);
  await start(page);
  expect(await records(page)).toEqual({ keys: ["trainer"], texts: [] });
  await page.reload();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await openSessionPanel(page);
  await expect(forget(page)).toHaveCount(0);
  await page.keyboard.press("Escape");

  await endSession(page);
  expect(await records(page)).toEqual({ keys: [], texts: [] });
  await expect(forget(page)).toHaveCount(0);
  await expect(secretField(page)).toHaveValue("");
  await button(page, "Start session").click();
  await expect(secretField(page)).toHaveAccessibleDescription("Type the owner secret.");
  await secretField(page).fill(ownerSecret());
  await button(page, "Start session").click();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
});

test("a kept owner secret starts the next session, and can be forgotten", async ({ page }) => {
  await start(page, "/trainer.html", true);
  expect(await records(page)).toEqual({ keys: ["owner-secret", "trainer"], texts: [ownerSecret()] });
  await page.reload();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await endSession(page);
  // The key and the token are gone, and the secret waits for the next session.
  expect(await records(page)).toEqual({ keys: ["owner-secret"], texts: [ownerSecret()] });
  await expect(secretField(page)).toBeHidden();
  await expect(keepBox(page)).toHaveCount(0);
  await expect(forget(page)).toBeVisible();
  await button(page, "Start session").click();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();

  await endSession(page);
  await forget(page).click();
  await expect(secretField(page)).toBeVisible();
  // The choice is made again for each secret that is typed.
  await expect(keepBox(page)).not.toBeChecked();
  expect(await records(page)).toEqual({ keys: [], texts: [] });
});

test("a secret that the browser kept before the choice existed shows as kept", async ({ page }) => {
  await page.goto("/off.html");
  await page.evaluate(
    (secret) =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("checkin:/", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("records").put(secret, "owner-secret");
        request.onsuccess = () => resolve(request.result.close());
        request.onerror = () => reject(request.error);
      }),
    ownerSecret(),
  );
  await page.goto("/trainer.html");
  await expect(forget(page)).toBeVisible();
  await expect(secretField(page)).toBeHidden();
  await button(page, "Start session").click();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
});

test("the trainer page creates no database before a session", async ({ page }) => {
  await page.goto("/trainer.html", { waitUntil: "networkidle" });
  await expect(secretField(page)).toBeVisible();
  expect(await databases(page)).toEqual([]);

  await secretField(page).fill("a-wrong-secret");
  await keepBox(page).check();
  await button(page, "Start session").click();
  await expect(page.getByText("The owner secret is wrong.")).toBeVisible();
  expect(await databases(page)).toEqual([]);

  const session = await newLinkedSession();
  await session.end();
  await page.goto("/off.html");
  await page.goto(session.trainerLink("/trainer.html"));
  await expect(page.getByText(/^The session is over/)).toBeVisible();
  expect(await databases(page)).toEqual([]);
});

test("the box of the owner secret and its tick show with forced colours", async ({ browserName, page }) => {
  test.skip(browserName !== "chromium", "Only Chromium emulates forced colours.");
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, forcedColors: "active", reducedMotion: "reduce" });
    await page.goto("/trainer.html");
    await checkBox(keepBox(page), `the box in ${colorScheme}`);
  }
});

test("a browser that refuses storage is told so on the trainer page", async ({ page }) => {
  await refuseStorage(page);
  await page.goto("/trainer.html");
  await expect(page.getByText(/^Your browser does not let this site store data/)).toBeVisible();
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`the start form is readable in ${colorScheme}, and fits a narrow screen`, async ({ browserName, page }) => {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await page.goto("/trainer.html");
    await expect(keepBox(page)).toBeVisible();
    await checkControls(page, page.locator(".checkin-trainer"), browserName);
    await page.setViewportSize({ width: 320, height: 800 });
    const label = page.locator(".checkin-check");
    expect((await label.boundingBox())!.height).toBeGreaterThanOrEqual(24);
    const overflow = () => page.locator(".checkin-trainer").evaluate((root) => root.scrollWidth - root.clientWidth);
    expect(await overflow()).toBeLessThanOrEqual(0);
  });
}

test("remove, close joining, mark all as seen and end", async ({ page }) => {
  const session = await openSession(page);
  await session.add({ name: "Ada", messages: [message("first")] });
  await session.add({ name: "Bob", messages: [message("second")] });
  await expect(page.getByRole("heading", { name: "Messages 2 new", exact: true })).toBeVisible();
  const fresh = page.locator(".checkin-messages li").getByText("new", { exact: true });
  await expect(fresh).toHaveCount(2);
  await button(page, "Mark all as seen").click();
  await expect(page.getByRole("heading", { name: "Messages", exact: true })).toBeVisible();
  await expect(fresh).toHaveCount(0);

  await rows(page).filter({ hasText: "Ada" }).getByRole("button", { name: "Remove" }).click();
  await button(page, "Yes, remove").click();
  await expect(rows(page)).toHaveCount(1);
  await expect(page.locator(".checkin-bar")).toContainText("1 person · ends");

  await openSessionPanel(page);
  await expect(sessionPanel(page)).toContainText("New people can join");
  await button(page, "Close joining").click();
  await expect(button(page, "Open joining")).toBeVisible();
  await expect(sessionPanel(page)).toContainText("New people cannot join");
  // A trainer link does not bring the owner secret to this browser.
  await expect(forget(page)).toHaveCount(0);

  await button(page, "End session").click();
  await expect(sessionPanel(page)).toContainText("End the session for 1 person?");
  await expect(button(page, "Cancel")).toBeFocused();
  await button(page, "Cancel").click();
  await expect(rows(page)).toHaveCount(1);
  await button(page, "End session").click();
  await button(page, "Yes, end the session").click();
  await expect(page.getByText("Delete the saved trainer link.")).toBeVisible();
  await expect(page.getByRole("table")).toHaveCount(0);
});

test("junk that fills the session can be removed without ending it", async ({ page }) => {
  const session = await openSession(page);
  // What anyone with the join link can send from a script. A blank name is refused, so the state is never read.
  await Promise.all(Array.from({ length: LIMITS.participants }, () => session.add({ name: "" })));
  const count = page.getByText(`People whose latest data cannot be read: ${LIMITS.participants}`);
  await expect(count).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
  await expect(session.add({ name: "Ada" })).rejects.toMatchObject({ code: "full" });

  const remove = button(page, `Remove those not in the list (${LIMITS.participants})`);
  await expect(remove).toHaveAccessibleDescription(`People whose latest data cannot be read: ${LIMITS.participants}`);
  await remove.click();
  await expect(button(page, "Cancel")).toBeFocused();
  await button(page, "Cancel").click();
  await expect(remove).toBeFocused();
  await remove.click();
  await button(page, "Yes, remove").click();
  await expect(count).toBeHidden();
  // The button is gone with the note, so the focus goes to the trainer page.
  await expect(page.locator(".checkin-trainer")).toBeFocused();
  await expect(announcer(page)).toHaveText(`People removed: ${LIMITS.participants}`);

  await session.add({ name: "Ada" });
  await expect(names(page)).toHaveText(["Ada"]);
});

test("without the socket, the page says that it is not live", async ({ page }) => {
  await page.routeWebSocket(/\/live/, (socket) => socket.close());
  await openSessionWithoutSocket(page);
});

/** Records when the page asks for a socket, on its own clock. `none` leaves out the subprotocols. */
function watchSockets(page: Page, offer: "as they are" | "none") {
  return page.addInitScript((offer) => {
    const attempts: number[] = [];
    Object.assign(window, { attempts });
    window.WebSocket = new Proxy(WebSocket, {
      construct(Real, [url, protocols]: [string, string[]]) {
        attempts.push(Date.now());
        return offer === "none" ? new Real(url) : new Real(url, protocols);
      },
    });
  }, offer);
}

async function expectAttempts10SecondsApart(page: Page) {
  const attempts = () => page.evaluate(() => (window as unknown as { attempts: number[] }).attempts);
  await later(page, 5000, async () => (await attempts()).length).toBeGreaterThan(2);
  const times = await attempts();
  for (const [index, time] of times.slice(1).entries()) {
    expect(time - times[index]!).toBeGreaterThanOrEqual(10_000);
  }
}

test("the relay refuses a page from before the subprotocol, and that page still works", async ({ page }) => {
  await watchSockets(page, "none");
  await page.clock.install();
  const session = await newLinkedSession();
  await page.goto(session.trainerLink("/trainer.html"));
  await expect(page.getByText("Not live, updated every 10 seconds", { exact: true })).toBeVisible();
  await session.add({ name: "Ada" });
  await later(page, 5000, () => rows(page).count()).toBe(1);
  await expectAttempts10SecondsApart(page);
});

test("a page with a wrong token says that it is offline, and waits 10 seconds before it tries again", async ({ page }) => {
  await watchSockets(page, "as they are");
  await page.clock.install();
  const session = await newLinkedSession(newToken());
  await page.goto(session.trainerLink("/trainer.html"));
  await expect(page.getByText("Offline", { exact: true })).toBeVisible();
  await expectAttempts10SecondsApart(page);
});

test("HTML in a name or a message shows as text", async ({ page }) => {
  const session = await openSession(page);
  await session.add({ name: "<img src=x onerror=alert(1)>", help: help(1), messages: [message("<b>bold</b>")] });
  await expect(rows(page)).toContainText("<img src=x onerror=alert(1)>");
  await expect(requests(page)).toContainText("<b>bold</b>");
  await expect(page.locator(".checkin-trainer :is(img, b)")).toHaveCount(0);
});

for (const path of PAGES) {
  test(`the join view on ${path} holds nothing private`, async ({ browser, page }) => {
    const { joinLink } = await startWithForm(page, path);
    const ada = await participant(browser, joinLink, "Ada");
    await ada.panel.getByRole("button", { name: "I need help" }).click();
    await ada.panel.getByRole("textbox", { name: "Message to the trainer" }).fill("my secret question");
    await ada.panel.getByRole("button", { name: "Send", exact: true }).click();
    await expect(requests(page)).toContainText("Ada");
    await expect(page.locator(".checkin-messages")).toContainText("my secret question");
    await expect(page.getByLabel("Trainer link")).toBeVisible();

    await button(page, "Show the join link").click();
    const view = joinView(page);
    const words = (await view.innerText()).split("\n").filter((line) => line.trim() !== "");
    expect(words.sort()).toEqual(["Close", "Copy the link", "Join the workshop", joinLink].sort());
    const markup = await view.evaluate((element) => element.outerHTML);
    for (const hidden of ["Ada", "secret question", "#checkin-trainer="]) expect(markup).not.toContain(hidden);

    expect(await view.evaluate((element) => element.matches(":modal"))).toBe(true);
    const { width, height } = page.viewportSize()!;
    expect(await view.boundingBox()).toEqual({ x: 0, y: 0, width, height });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      expect(await readCode(page, view.getByRole("img", { name: "QR code of the join link" })), colorScheme).toBe(joinLink);
    }
    await ada.context.close();
  });

  test(`the error of an action in the lists stays in view on ${path}`, async ({ page }) => {
    // The header of the test site shows only below 992 px.
    await page.setViewportSize({ width: 900, height: 600 });
    const session = await newLinkedSession();
    await Promise.all(Array.from({ length: 40 }, (_, index) => session.add({ name: `P${index + 10}` })));
    await page.goto(session.trainerLink(path));
    await expect(rows(page)).toHaveCount(40);
    await page.route(`${RELAY}/**`, (route) => route.abort());
    const last = rows(page).last();
    await last.getByRole("button", { name: "Remove" }).click();
    await last.getByRole("button", { name: "Yes, remove" }).click();
    const error = page.getByRole("alert").filter({ hasText: "The relay did not answer." });
    await expect(error).toBeInViewport({ ratio: 1 });
    await expect(last).toBeInViewport();
    const isOnTop = await error.evaluate((element) => {
      const { left, top, width, height } = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(left + width / 2, top + height / 2));
    });
    expect(isOnTop).toBe(true);
  });
}

test("the join view does not open by itself after the start", async ({ page }) => {
  await start(page);
  await expect(page.getByText("opens everything and cannot be shown again")).toBeVisible();
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
});

test("a request that arrives while the join view is open is announced after it closes", async ({ page }) => {
  const session = await openSession(page);
  const ada = await session.add({ name: "Ada" });
  await expect(rows(page)).toHaveCount(1);
  const regions = page.locator(".checkin-announcer");
  const allEmpty = async () => {
    await expect(regions).not.toHaveCount(0);
    expect((await regions.allTextContents()).join("")).toBe("");
  };

  await button(page, "Show the join link").click();
  await ada({ help: help(0) });
  await expect(page).toHaveTitle(/^\(1\)/);
  await allEmpty();
  await ada({});
  await expect(page).toHaveTitle(/^Trainer/);
  await page.keyboard.press("Escape");
  await expect(joinView(page)).toBeHidden();
  await allEmpty();

  await button(page, "Show the join link").click();
  await ada({ help: help(0) });
  await expect(page).toHaveTitle(/^\(1\)/);
  await allEmpty();
  await page.keyboard.press("Escape");
  await expect(announcer(page)).toHaveText("Ada needs help.");
});

test("a refused copy selects the link", async ({ page }) => {
  await page.addInitScript(() => {
    navigator.clipboard.writeText = () => Promise.reject(new DOMException("refused", "NotAllowedError"));
  });
  await openSession(page);
  await button(page, "Show the join link").click();
  await button(page, "Copy the link").click();
  await expect(joinView(page).getByRole("status")).toHaveText("Copy the selected link.");
  expect(await page.evaluate(() => String(getSelection()))).toBe(await joinLinkIn(page).innerText());
});

for (const name of ["Show the join link", "Session"]) {
  test(`the end in another tab closes the dialog of "${name}"`, async ({ context, page }) => {
    await openSession(page);
    const other = await context.newPage();
    await other.goto("/trainer.html");
    await openSessionPanel(other);
    await button(page, name).click();
    await expect(page.locator("dialog[open]")).toHaveCount(1);
    await button(other, "End session").click();
    await button(other, "Yes, end the session").click();
    await expect(page.getByText("Delete the saved trainer link.")).toBeVisible();
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect(page.locator(".checkin-trainer")).toBeFocused();
  });
}

test("a failed action shows next to its control in the session panel", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openSession(page);
  await openSessionPanel(page);
  await page.route(`${RELAY}/**`, (route) => route.abort());
  await button(page, "Close joining").click();
  const error = sessionPanel(page).getByRole("alert").filter({ hasText: "The relay did not answer." });
  await expect(error).toBeInViewport();
  const { y, height } = (await button(page, "Close joining").boundingBox())!;
  expect((await error.boundingBox())!.y - (y + height)).toBeLessThan(40);
});

test("the button opens and closes the session panel, which forgets an open question", async ({ page }) => {
  await openSession(page);
  const opener = button(page, "Session");
  await expect(opener).toHaveAttribute("aria-expanded", "false");
  await openSessionPanel(page);
  await expect(opener).toHaveAttribute("aria-expanded", "true");
  await button(page, "End session").click();
  await expect(button(page, "Yes, end the session")).toBeVisible();
  // The panel can cover the button, which the keyboard still reaches.
  await opener.press("Enter");
  await expect(sessionPanel(page)).toBeHidden();
  await openSessionPanel(page);
  await expect(button(page, "End session")).toBeVisible();
  await expect(button(page, "Yes, end the session")).toHaveCount(0);
});

test("forgetting the secret keeps the focus in the session panel", async ({ page }) => {
  await start(page, "/trainer.html", true);
  await openSessionPanel(page);
  // Safari gives a button no focus on a click.
  await forget(page).press("Enter");
  await expect(forget(page)).toHaveCount(0);
  await expect(sessionPanel(page).getByRole("heading", { name: "Session", exact: true })).toBeFocused();
});

test("a lost connection shows in the bar and in a note", async ({ page }) => {
  await page.routeWebSocket(/\/live/, (socket) => socket.close());
  await page.clock.install();
  await openSessionWithoutSocket(page);
  await page.route(`${RELAY}/**`, (route) => route.abort());
  await later(page, 5000, () => page.getByText("Offline", { exact: true }).count()).toBe(1);
  await expect(page.getByText("Offline. The page tries again.", { exact: true })).toBeVisible();
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`the bar and both dialogs are readable in ${colorScheme}`, async ({ browserName, page }) => {
    test.slow();
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await start(page);
    await checkControls(page, page.locator(".checkin-trainer"), browserName);
    await openSessionPanel(page);
    await checkControls(page, sessionPanel(page), browserName);
    await page.keyboard.press("Escape");
    await button(page, "Show the join link").click();
    await checkControls(page, joinView(page), browserName);
  });
}

for (const path of PAGES) {
  test(`100 people stay usable on ${path}, without violations in light and dark`, async ({ page }, info) => {
    test.slow();
    const session = await newLinkedSession();
    const sends: Awaited<ReturnType<typeof session.add>>[] = [];
    for (let index = 0; index < 100; index += 10) {
      await Promise.all(
        Array.from({ length: 10 }, async (_, offset) => {
          sends[index + offset] = await session.add({
            name: `Person number ${index + offset}`,
            place: place("A page with a fairly long title", "Exercise 3"),
            progress: progress((index + offset) % 3, offset % 5),
            help: offset === 0 && index < 30 ? help(index) : null,
            messages: offset === 1 && index < 30 ? [message("a".repeat(200))] : [],
          });
        }),
      );
    }
    await page.goto(session.trainerLink(path));
    await expect(rows(page)).toHaveCount(100);
    // An update then arrives while the list is full.
    await expect(page.getByText("Live", { exact: true })).toBeVisible();
    await expect(requests(page)).toHaveCount(3);
    await page.getByLabel("Sort by").selectOption({ label: "last change" });
    const remove = rows(page).filter({ hasText: "Person number 42" }).getByRole("button", { name: "Remove" });
    await remove.focus();
    await remove.evaluate((element) => element.scrollIntoView({ block: "center" }));
    const top = () => remove.evaluate((element) => element.getBoundingClientRect().top);
    const before = await top();
    // This one moves to the top of the list, and a request appears above the list.
    await sends[55]!({ help: help(1) });
    await expect(requests(page)).toHaveCount(4);
    await expect(names(page).first()).toHaveText("Person number 55");
    await expect(rows(page)).toHaveCount(100);
    await expect(remove).toBeFocused();
    expect(Math.abs((await top()) - before)).toBeLessThan(2);
    for (const [width, height] of [[1280, 800], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await names(page).last().scrollIntoViewIfNeeded();
      await expect(names(page).last()).toBeInViewport();
    }
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.reload();
      await expect(rows(page)).toHaveCount(100);
      const { violations } = await new AxeBuilder({ page }).include(".checkin-trainer").analyze();
      expect(violations, `${info.project.name} ${scheme}`).toEqual([]);
    }
  });
}

test("Seen keeps its place and the focus", async ({ page }) => {
  const session = await openSession(page);
  await session.add({ name: "Ada", help: help(1) });
  const sent: string[] = [];
  page.on("request", (request) => {
    if (request.url().startsWith(RELAY) && request.method() !== "GET") sent.push(request.url());
  });
  const request = requests(page).filter({ hasText: "Ada" });
  const seen = request.getByRole("button", { name: "Seen" });
  await expect(seen.locator("svg")).toHaveCount(0);
  const before = (await seen.boundingBox())!;
  await seen.press("Enter");
  await expect(seen).toHaveAttribute("aria-disabled", "true");
  await expect(seen.locator("svg")).toHaveCount(1);
  const after = (await seen.boundingBox())!;
  for (const side of ["x", "y", "width", "height"] as const) expect(Math.abs(after[side] - before[side]), side).toBeLessThan(1);
  await expect(seen).toBeFocused();
  expect(sent.length).toBeGreaterThan(0);
  const count = sent.length;
  await seen.press("Enter");
  await seen.press("Space");
  // A request that does go out shows that the two presses had their turn.
  await request.getByRole("button", { name: "Done" }).click();
  await expect(request).toHaveCount(0);
  expect(sent.length).toBe(count + 1);
});

test("the width of the area decides on cards", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const session = await openSession(page);
  await session.add({ name: "Ada", progress: progress(1) });
  await expect(rows(page)).toHaveCount(1);
  const row = page.locator(".checkin-people tbody tr");
  const label = () =>
    row.locator("td").first().evaluate((element) => getComputedStyle(element, "::before").content);
  await expect(row).toHaveCSS("display", "table-row");

  await page.addStyleTag({ content: ".checkin-trainer { max-width: 600px; }" });
  await expect(row).not.toHaveCSS("display", "table-row");
  expect(await label()).toContain("Now on");
  await expect(page.getByRole("table")).toHaveCount(1);
  await expect(page.getByRole("columnheader")).toHaveCount(6);
  await expect(names(page)).toHaveText(["Ada"]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);
});

test("a bar is hidden from assistive technology, and shows the part that is done", async ({ page }) => {
  const session = await openSession(page);
  await session.add({ name: "Ada", progress: progress(1) });
  await session.add({ name: "Bob" });
  const ada = rows(page).filter({ hasText: "Ada" });
  const bar = ada.locator(".checkin-meter").first();
  await expect(ada.getByRole("cell").nth(1)).toHaveText("1 of 2");
  await expect(bar).toHaveAttribute("aria-hidden", "true");
  const share = await bar.evaluate((element) => element.firstElementChild!.getBoundingClientRect().width / element.clientWidth);
  expect(share).toBeCloseTo(0.5, 1);
  const bob = rows(page).filter({ hasText: "Bob" });
  await expect(bob.getByRole("cell").nth(1)).toHaveText("Not shared");
  await expect(bob.locator(".checkin-meter:visible")).toHaveCount(0);
  await expect(page.getByRole("progressbar")).toHaveCount(0);
});

test("an empty session shows one note and no list", async ({ page }) => {
  const session = await openSession(page);
  const trainer = page.locator(".checkin-trainer");
  const nobody = trainer.locator(".checkin-note").filter({ hasText: "Nobody has joined yet." });
  await expect(nobody).toBeVisible();
  await expect(trainer.getByRole("heading", { level: 2 })).toHaveCount(0);
  await expect(trainer.getByRole("list")).toHaveCount(0);
  await expect(trainer.getByRole("table")).toHaveCount(0);
  await expect(page.getByLabel("Sort by")).toBeHidden();
  await session.add({ name: "Ada" });
  await expect(rows(page)).toHaveCount(1);
  await expect(nobody).toBeHidden();
});

test("names keep their capitals", async ({ page }) => {
  const session = await openSession(page);
  await page.addStyleTag({ content: "th { text-transform: uppercase; }" });
  await session.add({ name: "McAda" });
  await expect(names(page)).toHaveCSS("text-transform", "none");
});

test("in an embedded document, the links open the document itself", async ({ page, browser }) => {
  const { joinLink, trainerLink } = await startWithForm(page, "/single/embedded.html");
  expect(joinLink).toMatch(/\/single\/embedded\.html#checkin=[\w-]{22}$/);
  expect(trainerLink).toMatch(/\/single\/embedded\.html#checkin-trainer=[\w-]{22}\.[\w-]{43}$/);
  const ada = await participant(browser, joinLink, "Ada");
  await expect(names(page)).toHaveText(["Ada"]);
  expect(ada.page.url()).not.toContain("#");
  await ada.context.close();
});

test("a trainer link of the start form opens the session in another browser", async ({ page, browser }) => {
  const { trainerLink } = await startWithForm(page);
  const context = await browser.newContext();
  const second = await context.newPage();
  await second.goto(trainerLink);
  await expect(second.getByText("Live", { exact: true })).toBeVisible();
  await expect(second).toHaveURL("/trainer.html");
  await context.close();
});

test("in a single document, a participant who opens the join link joins and appears on the trainer page", async ({
  page,
  browser,
}) => {
  const { joinLink } = await startWithForm(page, "/single/example.html");
  expect(joinLink).toMatch(/\/checkin-open\.html#checkin=[\w-]{22}&page=\/single\/example\.html$/);
  // Without a join link, the trainer has no participant panel.
  await expect(page.locator(".checkin-launcher")).toHaveCount(0);

  const ada = await participant(browser, joinLink, "Ada");
  await expect(names(page)).toHaveText(["Ada"]);

  // The mark of the join link brings the panel back without the link.
  await ada.page.reload();
  await expect(ada.page.locator(".checkin-launcher")).toBeVisible();
  await expect(ada.page.locator(".checkin-trainer")).toBeVisible();
  await ada.context.close();
});
