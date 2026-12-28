import { expect, type Page } from "@playwright/test";

export async function refuseStorage(page: Page): Promise<void> {
  await page.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", {
      get() {
        throw new DOMException("refused", "SecurityError");
      },
    });
  });
}

/** Polls a value while the time of the page passes. */
export const later = <T>(page: Page, step: number, read: () => Promise<T>) =>
  expect.poll(async () => {
    await page.clock.runFor(step);
    return read();
  });
