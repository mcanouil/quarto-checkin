import AxeBuilder from "@axe-core/playwright";
import { type Browser, expect, type Page, test } from "@playwright/test";
import jsQR from "jsqr";
import type { ParticipantState } from "../../src/shared/protocol";
import { later } from "./helpers";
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
const announcer = (page: Page) => page.locator(".checkin-trainer .checkin-announcer");

async function startWithForm(page: Page, path = "/trainer.html") {
  await page.goto(path);
  await page.getByLabel("Owner secret").fill(ownerSecret());
  await button(page, "Start session").click();
  await expect(page.getByLabel("Trainer link")).toBeVisible();
  return {
    joinLink: await page.getByLabel("Join link", { exact: true }).inputValue(),
    trainerLink: await page.getByLabel("Trainer link").inputValue(),
  };
}

async function openSession(page: Page, path = "/trainer.html") {
  const session = await newLinkedSession();
  await page.goto(session.trainerLink(path));
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  return session;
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
    await expect(page.getByLabel("Owner secret")).toBeVisible();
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

    for (const [name, link] of [["Copy join link", joinLink], ["Copy trainer link", trainerLink]] as const) {
      await button(page, name).click();
      await expect(page.locator("body")).toHaveAttribute("data-copied", link);
    }

    const image = await page.getByRole("img", { name: "QR code of the join link" }).evaluate(async (svg) => {
      const picture = new Image();
      picture.src = `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
      await picture.decode();
      const canvas = Object.assign(document.createElement("canvas"), { width: 400, height: 400 });
      const context = canvas.getContext("2d")!;
      context.drawImage(picture, 0, 0, 400, 400);
      return Array.from(context.getImageData(0, 0, 400, 400).data);
    });
    expect(jsQR(new Uint8ClampedArray(image), 400, 400)?.data).toBe(joinLink);

    await button(page, "Hide the trainer link").click();
    await button(page, "Keep it shown").click();
    await expect(page.getByLabel("Trainer link")).toBeVisible();
    await button(page, "Hide the trainer link").click();
    await button(page, "Yes, hide it").click();
    await expect(page.getByLabel("Trainer link")).toHaveCount(0);
    await page.reload();
    await expect(page.getByText("Live", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Trainer link")).toHaveCount(0);
    await button(page, "Join link").click();
    await expect(page.getByLabel("Join link", { exact: true })).toHaveValue(joinLink);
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
  await button(page, "Join link").click();
  const ada = await participant(browser, await page.getByLabel("Join link", { exact: true }).inputValue(), "Ada");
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

test("the owner secret is kept, and can be forgotten", async ({ page }) => {
  await startWithForm(page);
  await button(page, "End session").click();
  await button(page, "Yes, end the session").click();
  await expect(button(page, "Start session")).toBeVisible();
  await expect(page.getByLabel("Owner secret")).toBeHidden();
  await button(page, "Forget the owner secret on this browser").click();
  await expect(page.getByLabel("Owner secret")).toBeVisible();
  await button(page, "Start session").click();
  await expect(page.getByLabel("Owner secret")).toHaveAccessibleDescription("Type the owner secret.");
});

test("remove, close joining, mark all as seen and end", async ({ page }) => {
  const session = await openSession(page);
  await session.add({ name: "Ada", messages: [message("first")] });
  await session.add({ name: "Bob", messages: [message("second")] });
  await expect(page.getByRole("heading", { name: "Messages (2, 2 new)" })).toBeVisible();
  await button(page, "Mark all as seen").click();
  await expect(page.getByRole("heading", { name: "Messages (2, 0 new)" })).toBeVisible();

  await rows(page).filter({ hasText: "Ada" }).getByRole("button", { name: "Remove" }).click();
  await button(page, "Yes, remove").click();
  await expect(rows(page)).toHaveCount(1);

  await button(page, "Close joining").click();
  await expect(button(page, "Open joining")).toBeVisible();

  await button(page, "End session").click();
  await button(page, "Cancel").click();
  await expect(rows(page)).toHaveCount(1);
  await button(page, "End session").click();
  await button(page, "Yes, end the session").click();
  await expect(page.getByText("Delete the saved trainer link.")).toBeVisible();
  await expect(page.getByRole("table")).toHaveCount(0);
});

test("without the socket, the page says that it is not live", async ({ page }) => {
  await page.routeWebSocket(/\/live/, (socket) => socket.close());
  const session = await newLinkedSession();
  await page.goto(session.trainerLink("/trainer.html"));
  await expect(page.getByText("Not live, updated every 10 seconds", { exact: true })).toBeVisible();
});

test("HTML in a name or a message shows as text", async ({ page }) => {
  const session = await openSession(page);
  await session.add({ name: "<img src=x onerror=alert(1)>", help: help(1), messages: [message("<b>bold</b>")] });
  await expect(rows(page)).toContainText("<img src=x onerror=alert(1)>");
  await expect(requests(page)).toContainText("<b>bold</b>");
  await expect(page.locator(".checkin-trainer :is(img, b)")).toHaveCount(0);
});

for (const path of PAGES) {
  test(`100 people stay usable on ${path}, without violations in light and dark`, async ({ page }, info) => {
    test.slow();
    const session = await newLinkedSession();
    for (let index = 0; index < 100; index += 10) {
      await Promise.all(
        Array.from({ length: 10 }, (_, offset) =>
          session.add({
            name: `Person number ${index + offset}`,
            place: place("A page with a fairly long title", "Exercise 3"),
            progress: progress((index + offset) % 3, offset % 5),
            help: offset === 0 && index < 30 ? help(index) : null,
            messages: offset === 1 && index < 30 ? [message("a".repeat(200))] : [],
          }),
        ),
      );
    }
    await page.goto(session.trainerLink(path));
    await expect(rows(page)).toHaveCount(100);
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
