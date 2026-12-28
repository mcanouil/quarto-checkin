import { expect, test, type Page } from "@playwright/test";

const id = "AbCdEfGhIjKlMnOpQr-_12";
const scalar = "0123456789abcdefghijABCDEFGHIJ0123456789-_x";
const join = `#checkin=${id}`;
const trainer = `#checkin-trainer=${id}.${scalar}`;

const state = (page: Page) =>
  page.evaluate(() => ({
    link: window.quartoCheckin?.link,
    address: location.href,
    history: JSON.stringify(history.state),
  }));

test("a join link is read, and its fragment removed", async ({ page }) => {
  await page.goto(`/setup.html?a=1${join}`);
  const { link, address } = await state(page);
  expect(link).toEqual({ kind: "join", sessionId: id });
  expect(new URL(address).pathname + new URL(address).search + new URL(address).hash).toBe("/setup.html?a=1");
});

test("a trainer link is read, and its fragment removed", async ({ page }) => {
  await page.goto(`/setup.html${trainer}`);
  const { link, address } = await state(page);
  expect(link).toEqual({ kind: "trainer", sessionId: id, scalar });
  expect(address).not.toContain("#");
});

test("no other script sees the fragment", async ({ page }) => {
  await page.route(/\.js$/, async (route) => {
    if (route.request().url().endsWith("/checkin-head.js")) return route.continue();
    const response = await route.fetch();
    await route.fulfill({
      response,
      body: `(window.seen ??= []).push(location.href);\n${await response.text()}`,
    });
  });
  await page.goto(`/setup.html${trainer}`);
  const seen = await page.evaluate(() => (window as unknown as { seen: string[] }).seen);
  expect(seen.length).toBeGreaterThan(5);
  expect(seen.filter((address) => address.includes("#"))).toEqual([]);
});

test("the fragment of a heading stays", async ({ page }) => {
  await page.goto("/setup.html#title-block-header");
  const { link, address } = await state(page);
  expect(link).toBeNull();
  expect(new URL(address).hash).toBe("#title-block-header");
});

test("the key does not come back with the Back button", async ({ page }) => {
  await page.goto("/index.html");
  await page.goto(`/setup.html${trainer}`);
  await page.goto("/first.html");
  await page.goBack();
  const { address, history } = await state(page);
  expect(new URL(address).pathname).toBe("/setup.html");
  expect(address + history).not.toContain("checkin");
  expect(address + history).not.toContain(scalar);
});

for (const fragment of [
  "#checkin=",
  "#checkin=short",
  `#checkin=${id}extra`,
  `#checkin=%E0%A4%A`,
  `#checkin-trainer=${id}`,
  `#checkin-trainer=${id}.${scalar.slice(1)}`,
]) {
  test(`the malformed link ${fragment} gives null, and the page works`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`/setup.html${fragment}`);
    const { link, address } = await state(page);
    expect(link).toBeNull();
    // It can hold a part of a key.
    expect(address).not.toContain("#");
    await expect(page.getByRole("checkbox")).toHaveCount(2);
    expect(errors).toEqual([]);
  });
}

test("a link opened on the page that is already open is read", async ({ page }) => {
  await page.goto("/setup.html");
  await page.evaluate((hash) => {
    location.hash = hash;
  }, join);
  await expect.poll(async () => (await state(page).catch(() => null))?.link).toEqual({ kind: "join", sessionId: id });
  expect(page.url()).not.toContain("#");
});

test("a provider that loads between the two scripts is kept", async ({ page }) => {
  await page.route("**/quarto-nav.js", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `window.quartoCheckin ??= { provide(provider) { this.provider = provider; } };
        window.quartoCheckin.provide({ read: () => ({ modules: [], boxes: { ticked: 7, total: 9 } }), subscribe() {} });`,
    }),
  );
  await page.goto(`/setup.html${join}`);
  expect(await page.evaluate(() => window.quartoCheckin?.read?.().boxes)).toEqual({ ticked: 7, total: 9 });
  expect((await state(page)).link).toEqual({ kind: "join", sessionId: id });
});
