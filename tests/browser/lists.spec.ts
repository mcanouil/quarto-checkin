import { expect, test, type Page } from "@playwright/test";

import type { CheckinApi } from "../../src/browser/main";
import type { ProgressProvider } from "../../src/browser/progress";
import type { Progress } from "../../src/shared/protocol";

type CheckinWindow = Window & { quartoCheckin: CheckinApi };

const read = (page: Page) => page.evaluate(() => (window as unknown as CheckinWindow).quartoCheckin.read());

const custom: Progress = { modules: [{ title: "Custom", opened: 2, total: 9 }], boxes: { ticked: 3, total: 4 } };

test("each item is a checkbox labelled by its text", async ({ page }) => {
  await page.goto("/setup.html");
  await expect(page.getByRole("checkbox")).toHaveCount(2);
  await expect(page.getByRole("checkbox", { name: "Install Quarto" })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "Open the project folder" })).toBeVisible();
});

test("each target is at least 24 px high", async ({ page }) => {
  await page.goto("/setup.html");
  const label = page.locator("label", { hasText: "Install Quarto" });
  expect((await label.boundingBox())?.height).toBeGreaterThanOrEqual(24);
});

test("a tick stays after a reload", async ({ page }) => {
  await page.goto("/setup.html");
  await page.getByRole("checkbox", { name: "Install Quarto" }).check();
  await page.reload();
  await expect(page.getByRole("checkbox", { name: "Install Quarto" })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Open the project folder" })).not.toBeChecked();
});

test("the same text on two pages shares one tick", async ({ page }) => {
  await page.goto("/setup.html");
  await page.getByRole("checkbox", { name: "Install Quarto" }).check();
  await page.goto("/first.html");
  await expect(page.getByRole("checkbox", { name: "Install Quarto" })).toBeChecked();
  await page.getByRole("checkbox", { name: "Install Quarto" }).uncheck();
  await page.goto("/setup.html");
  await expect(page.getByRole("checkbox", { name: "Install Quarto" })).not.toBeChecked();
});

test("the default provider reads the sidebar pages and the boxes", async ({ page }) => {
  // A join link with no session behind it: the provider counts from here.
  await page.goto("/index.html#checkin=AbCdEfGhIjKlMnOpQr-_12");
  expect(await read(page)).toEqual({ modules: [{ title: "Course", opened: 1, total: 5 }], boxes: { ticked: 0, total: 0 } });
  await page.goto("/setup.html");
  await page.getByRole("checkbox", { name: "Install Quarto" }).check();
  // The root URL and index.html are one page.
  await page.goto("/");
  await page.goto("/setup.html");
  expect(await read(page)).toEqual({ modules: [{ title: "Course", opened: 2, total: 5 }], boxes: { ticked: 1, total: 2 } });
});

test("provide() after the script replaces the default, and the last call wins", async ({ page }) => {
  await page.goto("/setup.html");
  await page.evaluate((progress) => {
    const api = (window as unknown as CheckinWindow).quartoCheckin;
    api.provide({ read: () => ({ ...progress, modules: [] }), subscribe: () => {} });
    api.provide({ read: () => progress, subscribe: () => {} });
  }, custom);
  expect(await read(page)).toEqual(custom);
});

test("provide() before the script replaces the default", async ({ page }) => {
  await page.addInitScript((progress) => {
    // A provider that loads first creates the object itself.
    const target = window as unknown as { quartoCheckin?: { provider?: unknown; provide(p: unknown): void } };
    target.quartoCheckin ??= {
      provide(provider) {
        this.provider = provider;
      },
    };
    target.quartoCheckin.provide({ read: () => progress, subscribe: () => {} } satisfies ProgressProvider);
  }, custom);
  await page.goto("/setup.html");
  expect(await read(page)).toEqual(custom);
});

test("boxes still tick when storage is refused", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  // Only the keys of the extension: the scripts of Quarto do not expect a refusal.
  await page.addInitScript(() => {
    for (const method of ["getItem", "setItem"] as const) {
      const original = Storage.prototype[method] as (...args: string[]) => string | null;
      Storage.prototype[method] = function (this: Storage, ...args: string[]) {
        if (args[0]?.startsWith("checkin:")) throw new DOMException("refused", "SecurityError");
        return original.apply(this, args);
      } as never;
    }
  });
  await page.goto("/setup.html");
  const box = page.getByRole("checkbox", { name: "Install Quarto" });
  await box.check();
  await expect(box).toBeChecked();
  expect((await read(page)).boxes).toEqual({ ticked: 1, total: 2 });
  expect(errors).toEqual([]);
});

test("the site requests nothing beyond its own files", async ({ page }) => {
  const origins = new Set<string>();
  page.on("request", (request) => origins.add(new URL(request.url()).origin));
  await page.goto("/setup.html");
  await page.getByRole("checkbox", { name: "Install Quarto" }).check();
  await page.goto("/first.html", { waitUntil: "networkidle" });
  expect([...origins]).toEqual(["http://localhost:4173"]);
});

test("a page without a relay keeps a plain list", async ({ page }) => {
  await page.goto("/off.html");
  await expect(page.locator(".checkin-list li")).toHaveText("A plain item");
  await expect(page.getByRole("checkbox")).toHaveCount(0);
});
