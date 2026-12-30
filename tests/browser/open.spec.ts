// The opening page: it takes the key out of a link before a page with other scripts loads.
import { expect, type Page, test } from "@playwright/test";
import { refuseStorage, sample } from "./helpers";

const { id, scalar, join, trainer } = sample;

/** The opening page is beside the script of the trainer page. Its folder depends on the version of Quarto. */
async function openingPage(page: Page): Promise<string> {
  const html = await (await page.request.get("/trainer.html")).text();
  const [, folder] = /src="([^"]*\/)checkin-trainer\.js/.exec(html)!;
  return `/${folder}checkin-open.html`;
}

const open = async (page: Page, fragment: string) => page.goto((await openingPage(page)) + fragment);
/** The link that the course page took. The address changes before the scripts of that page run. */
async function link(page: Page) {
  await page.waitForFunction(() => window.quartoCheckin?.read !== undefined);
  return page.evaluate(() => window.quartoCheckin?.link);
}
const stored = (page: Page) => page.evaluate(() => JSON.stringify({ ...sessionStorage }));

test("a join link reaches the course page, and stays nowhere", async ({ page }) => {
  await open(page, `${join}&page=/setup.html`);
  await expect(page).toHaveURL("/setup.html");
  expect(await link(page)).toEqual({ kind: "join", sessionId: id });
  expect(await stored(page)).toBe("{}");
});

test("a trainer link reaches its page, and the query stays", async ({ page }) => {
  await open(page, `${trainer}&page=/setup.html?a=1&b=two%20words`);
  await expect(page).toHaveURL("/setup.html?a=1&b=two%20words");
  expect(await link(page)).toEqual({ kind: "trainer", sessionId: id, scalar });
  expect(await stored(page)).toBe("{}");
});

test("no script of the course page can read the key from the address", async ({ page }) => {
  await page.route(/\.js(\?.*)?$/, async (route) => {
    if (route.request().url().includes("/checkin-open.js")) return route.continue();
    const response = await route.fetch();
    const seen = `[location.href, document.referrer, JSON.stringify(history.state), window.name,
      ...performance.getEntriesByType("navigation").map((entry) => entry.name)]`;
    await route.fulfill({ response, body: `(globalThis.seen ??= []).push(${seen});\n${await response.text()}` });
  });
  await open(page, `${trainer}&page=/setup.html`);
  await expect(page).toHaveURL("/setup.html");
  await expect.poll(() => link(page)).toMatchObject({ kind: "trainer" });
  const seen = await page.evaluate(() => (globalThis as unknown as { seen: string[][] }).seen);
  expect(seen.length).toBeGreaterThan(5);
  expect(JSON.stringify(seen)).not.toContain(scalar);
  expect(JSON.stringify(seen)).not.toContain(id);
});

test("the opening page has no other script", async ({ page }) => {
  const html = await (await page.request.get(await openingPage(page))).text();
  expect(html.match(/<script[^>]*>/g)).toEqual(['<script src="checkin-open.js">']);
});

test("a script that a host adds to the opening page does not run", async ({ page }) => {
  const address = await openingPage(page);
  await page.route(`**${address}`, async (route) => {
    const response = await route.fetch();
    const added = '<script>globalThis.added = "inline"</script><script src="https://other.example/added.js"></script>';
    await route.fulfill({ response, body: (await response.text()).replace("</head>", `${added}</head>`) });
  });
  let asked = false;
  await page.route("https://other.example/**", (route) => {
    asked = true;
    return route.fulfill({ contentType: "text/javascript", body: 'globalThis.added = "other"' });
  });
  await page.goto(`${address}#checkin=incomplete`);
  await expect(page.locator("#message")).toBeVisible();
  expect(await page.evaluate(() => (globalThis as { added?: string }).added)).toBeUndefined();
  expect(asked).toBe(false);
});

test("the Back button skips the opening page", async ({ page }) => {
  await page.goto("/index.html");
  await open(page, `${join}&page=/setup.html`);
  await expect(page).toHaveURL("/setup.html");
  await page.goBack();
  await expect(page).toHaveURL("/index.html");
});

test("a malformed key opens the course page without a link", async ({ page }) => {
  await open(page, `#checkin-trainer=${id}.${scalar.slice(1)}&page=/setup.html`);
  await expect(page).toHaveURL("/setup.html");
  expect(await link(page)).toBeNull();
  expect(await stored(page)).toBe("{}");
});

for (const target of ["", "&page=", "&page=//evil.example/", "&page=https://evil.example/", "&page=javascript:alert(1)", "&page=http://["]) {
  test(`a link with the target "${target}" opens nothing`, async ({ page }) => {
    await open(page, trainer + target);
    await expect(page.getByText("This link does not open.")).toBeVisible();
    await expect(page.getByRole("link")).toBeHidden();
    expect(page.url()).not.toContain("#");
    expect(await stored(page)).toBe("{}");
  });
}

test("without storage, the opening page says so and leads to the course without the key", async ({ page }) => {
  await refuseStorage(page, "sessionStorage");
  await open(page, `${join}&page=/setup.html`);
  await expect(page.getByText("This link does not open.")).toBeVisible();
  expect(page.url()).not.toContain("#");
  await page.getByRole("link", { name: "Go to the course" }).click();
  await expect(page).toHaveURL("/setup.html");
  expect(await link(page)).toBeNull();
  await expect(page.getByRole("checkbox")).toHaveCount(2);
});

test("a second link opens from a page that shows the message", async ({ page }) => {
  await open(page, join);
  await expect(page.getByText("This link does not open.")).toBeVisible();
  await page.evaluate((hash) => {
    location.hash = hash;
  }, `${join}&page=/setup.html`);
  await expect(page).toHaveURL("/setup.html");
  await expect.poll(() => link(page)).toEqual({ kind: "join", sessionId: id });
});
