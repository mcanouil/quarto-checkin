// The simulated session of the documentation website, on the page that the website publishes.
import { expect, type Page, test } from "@playwright/test";
import { later } from "./helpers";
import { newLinkedSession } from "./trainer";

const DEMO = "/try-trainer.html";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const requests = (page: Page) => page.getByRole("list", { name: /^Needs help/ }).getByRole("listitem");
const people = (page: Page) => page.getByRole("table").getByRole("rowheader");

async function start(page: Page, key = "demo") {
  await page.goto(DEMO);
  await page.getByLabel("Owner secret").fill(key);
  await button(page, "Start session").click();
}

async function openDemo(page: Page) {
  await start(page);
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await expect(people(page)).toHaveCount(5);
}

test("the public key opens a session with people, and nothing leaves the website", async ({ page, baseURL }) => {
  const outside: string[] = [];
  page.on("request", (request) => {
    if (!request.url().startsWith(baseURL!)) outside.push(request.url());
  });
  page.on("websocket", (socket) => outside.push(socket.url()));
  await openDemo(page);
  await expect(requests(page)).toHaveCount(1);
  const seen = requests(page).getByRole("button", { name: /^Seen/ });
  await seen.click();
  await expect(seen).toHaveAttribute("aria-disabled", "true");
  await requests(page).getByRole("button", { name: /^Done/ }).click();
  await expect(requests(page)).toHaveCount(0);
  expect(outside).toEqual([]);
});

test("another key is refused", async ({ page }) => {
  await start(page, "another");
  await expect(page.getByText(/Type "demo" as the owner secret/)).toBeVisible();
  await expect(people(page)).toHaveCount(0);
});

test("people continue to work while the trainer watches", async ({ page }) => {
  await page.clock.install();
  await openDemo(page);
  await later(page, 5_000, () => requests(page).count()).toBe(2);
  await later(page, 5_000, () => people(page).count()).toBe(6);
});

test("nobody joins after the trainer closed joining", async ({ page }) => {
  await page.clock.install();
  await openDemo(page);
  await button(page, "Session").click();
  await button(page, "Close joining").click();
  await expect(page.getByText("New people cannot join", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await later(page, 5_000, () => requests(page).count()).toBe(2);
  await page.clock.runFor(120_000);
  await expect(people(page)).toHaveCount(5);
});

test("the end of the session deletes everybody, and a new one can start", async ({ page }) => {
  await openDemo(page);
  await button(page, "Session").click();
  await button(page, "End session").click();
  await button(page, "Yes, end the session").click();
  await expect(page.getByText(/^The session is over/)).toBeVisible();
  await button(page, "Start session").click();
  await expect(people(page)).toHaveCount(5);
});

test("a reload starts again from the form", async ({ page }) => {
  await openDemo(page);
  await page.reload();
  await expect(button(page, "Start session")).toBeVisible();
  await expect(people(page)).toHaveCount(0);
});

test("the real session of the same website stays", async ({ page }) => {
  const session = await newLinkedSession();
  await session.add({ name: "Ada" });
  await page.goto(session.trainerLink("/trainer.html"));
  await expect(people(page)).toHaveText(["Ada"]);
  await openDemo(page);
  await page.goto("/trainer.html");
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await expect(people(page)).toHaveText(["Ada"]);
});

test("the demonstration in another tab does not end this one", async ({ page, context }) => {
  await openDemo(page);
  const other = await context.newPage();
  await other.goto(DEMO);
  // The browser keeps the key, so there is none to type.
  await button(other, "Start session").click();
  await expect(people(other)).toHaveCount(5);
  // Time for a message of the other tab to arrive.
  await page.waitForTimeout(500);
  await expect(page.getByText("Live", { exact: true })).toBeVisible();
  await expect(people(page)).toHaveCount(5);
});
