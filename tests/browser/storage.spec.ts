// What the website stores in the browser, before and after a join link.
import { expect, type Page, test } from "@playwright/test";
import { newSession } from "./trainer";

/** Every key, database and cookie of the origin. */
const stored = async (page: Page) => ({
  ...(await page.evaluate(async () => ({
    // Quarto keeps the chosen tab of a tabset under its own key, on every website.
    local: Object.keys(localStorage)
      .filter((key) => key !== "quarto-persistent-tabsets-data")
      .sort(),
    session: Object.keys(sessionStorage).sort(),
    databases: (await indexedDB.databases()).map(({ name }) => name).sort(),
  }))),
  cookies: (await page.context().cookies()).map(({ name }) => name),
});

const read = (page: Page) => page.evaluate(() => window.quartoCheckin!.read!().modules);

test("without a join link, the pages of the site store nothing", async ({ page }) => {
  for (const path of ["/index.html", "/setup.html", "/first.html", "/off.html", "/"]) {
    await page.goto(path, { waitUntil: "networkidle" });
    expect(await stored(page), path).toEqual({ local: [], session: [], databases: [], cookies: [] });
  }
});

for (const path of ["/trainer.html", "/trainer-dashboard.html", "/single/example.html"]) {
  test(`a visitor of the trainer page ${path} stores nothing`, async ({ page }) => {
    await page.goto(path, { waitUntil: "networkidle" });
    await expect(page.getByRole("checkbox", { name: "Keep the owner secret on this browser" })).toBeVisible();
    expect(await stored(page)).toEqual({ local: [], session: [], databases: [], cookies: [] });
  });
}

test("a tick before a join link stores the ticks and nothing else", async ({ page }) => {
  await page.goto("/setup.html");
  await page.getByRole("checkbox", { name: "Install Quarto" }).check();
  await page.goto("/first.html", { waitUntil: "networkidle" });
  expect(await stored(page)).toEqual({ local: ["checkin:/:ticks"], session: [], databases: [], cookies: [] });
});

test("after a join link, this page and the next ones store the pages and open the database", async ({ page }) => {
  const session = await newSession();
  await page.goto("/index.html");
  await page.goto(session.joinLink("/setup.html"));
  await expect(page.getByRole("dialog")).toBeVisible();
  const storage = {
    local: ["checkin:/:joined", "checkin:/:pages"],
    session: [],
    databases: ["checkin:/"],
    cookies: [],
  };
  expect(await stored(page)).toEqual(storage);
  // The page before the link does not count.
  expect(await read(page)).toEqual([{ title: "Course", opened: 1, total: 5 }]);

  await page.goto("/first.html", { waitUntil: "networkidle" });
  expect(await stored(page)).toEqual(storage);
  expect(await read(page)).toEqual([{ title: "Course", opened: 2, total: 5 }]);
  await expect(page.locator(".checkin-launcher")).toBeVisible();
});
