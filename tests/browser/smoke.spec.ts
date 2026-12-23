import { expect, test, type Page } from "@playwright/test";

const pages = ["index", "setup", "first", "second", "wrap-up"];

function watch(page: Page) {
  const errors: string[] = [];
  const scripts: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (request.url().endsWith("/checkin.js")) scripts.push(request.url());
  });
  return { errors, scripts };
}

const api = (page: Page) => page.evaluate(() => typeof (window as { quartoCheckin?: unknown }).quartoCheckin);

for (const name of pages) {
  test(`${name} loads the script without an error`, async ({ page }) => {
    const seen = watch(page);
    await page.goto(`/${name}.html`);
    expect(await api(page)).toBe("object");
    expect(seen.scripts).toHaveLength(1);
    expect(seen.errors).toEqual([]);
  });
}

test("a page without a relay loads nothing", async ({ page }) => {
  const seen = watch(page);
  await page.goto("/off.html");
  expect(await api(page)).toBe("undefined");
  expect(seen.scripts).toEqual([]);
  expect(seen.errors).toEqual([]);
});
