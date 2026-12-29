import { expect, test, type Page } from "@playwright/test";
import { refuseStorage } from "./helpers";
import { bundle } from "./bundle";
import type { Store } from "../../src/browser/store";

type Modules = typeof import("../../src/browser/store") & typeof import("../../src/shared/crypto");
type TestWindow = Window & { checkinTest: Modules; changes: number };

let script: string;

test.beforeAll(async () => {
  script = await bundle("checkinTest", "browser/store", "shared/crypto");
});

async function visit(page: Page) {
  await page.goto("/off.html");
  await page.addScriptTag({ content: script });
}

test("a value is kept, changed and deleted", async ({ page }) => {
  await visit(page);
  const values = await page.evaluate(async () => {
    const store = (await (window as unknown as TestWindow).checkinTest.openStore("a"))!;
    return [
      (await store.get("name")) === undefined,
      await store.update<string>("name", (value) => `${value}`),
      await store.update<string>("name", (value) => `${value}!`),
      await store.get("name"),
      (await store.update("name", () => undefined)) === undefined,
      (await store.get("name")) === undefined,
    ];
  });
  expect(values).toEqual([true, "undefined", "undefined!", "undefined!", true, true]);
});

test("reading creates no database, and the first stored value does", async ({ context }) => {
  const [page, other] = [await context.newPage(), await context.newPage()];
  for (const tab of [page, other]) await visit(tab);
  const names = () => page.evaluate(async () => (await indexedDB.databases()).map(({ name }) => name));

  const nothing = await page.evaluate(async () => {
    const target = window as unknown as TestWindow & { store: Store };
    target.store = (await target.checkinTest.openStore("a"))!;
    return [await target.store.get("name"), await target.store.update("name", () => undefined)];
  });
  expect(nothing).toEqual([undefined, undefined]);
  expect(await names()).toEqual([]);

  await other.evaluate(async () => {
    const store = (await (window as unknown as TestWindow).checkinTest.openStore("a"))!;
    await store.update("name", () => "Ada");
  });
  expect(await names()).toEqual(["checkin:a"]);
  // The tab that found no database reads the one that the other tab created.
  expect(await page.evaluate(() => (window as unknown as { store: Store }).store.get("name"))).toBe("Ada");
});

test("two stores share nothing", async ({ page }) => {
  await visit(page);
  const other = await page.evaluate(async () => {
    const { openStore } = (window as unknown as TestWindow).checkinTest;
    await (await openStore("a"))!.update("name", () => "Ada");
    return (await (await openStore("b"))!.get("name")) === undefined;
  });
  expect(other).toBe(true);
});

test("a change that throws rejects, and keeps the value", async ({ page }) => {
  await visit(page);
  const result = await page.evaluate(async () => {
    const store = (await (window as unknown as TestWindow).checkinTest.openStore("a"))!;
    await store.update("name", () => "Ada");
    const reason = await store
      .update("name", () => {
        throw new Error("refused");
      })
      .catch((error: Error) => error.message);
    return [reason, await store.get("name")];
  });
  expect(result).toEqual(["refused", "Ada"]);
});

test("a key that cannot be exported survives a reload", async ({ page }) => {
  await visit(page);
  const publicKey = await page.evaluate(async () => {
    const { newKeyPair, openStore, publicKeyText } = (window as unknown as TestWindow).checkinTest;
    const pair = await newKeyPair(false);
    await (await openStore("a"))!.update("keys", () => pair);
    return publicKeyText(pair.publicKey);
  });
  await page.reload();
  await page.addScriptTag({ content: script });
  const result = await page.evaluate(async () => {
    const { idOf, newKeyPair, open, openStore, publicKeyText, seal, sharedKey } = (window as unknown as TestWindow)
      .checkinTest;
    const pair = (await (await openStore("a"))!.get<CryptoKeyPair>("keys"))!;
    const trainer = await newKeyPair(false);
    const [own, other] = await Promise.all([publicKeyText(pair.publicKey), publicKeyText(trainer.publicKey)]);
    const [participantId, sessionId] = await Promise.all([idOf(own), idOf(other)]);
    const direction = "to-trainer";
    const envelope = await seal(await sharedKey(pair.privateKey, other, sessionId, direction), {
      sessionId,
      participantId,
      publicKey: own,
      seq: 1,
      direction,
      content: "works",
    });
    const key = await sharedKey(trainer.privateKey, own, sessionId, direction);
    return {
      publicKey: own,
      extractable: pair.privateKey.extractable,
      content: await open(key, { sessionId, participantId, direction, envelope }),
    };
  });
  expect(result).toEqual({ publicKey, extractable: false, content: "works" });
});

test("50 parallel changes from two tabs all count", async ({ context }) => {
  const tabs = [await context.newPage(), await context.newPage()];
  for (const tab of tabs) await visit(tab);
  await Promise.all(
    tabs.map((tab) =>
      tab.evaluate(async () => {
        const store = (await (window as unknown as TestWindow).checkinTest.openStore("a"))!;
        await Promise.all(Array.from({ length: 25 }, () => store.update<number>("count", (value) => (value ?? 0) + 1)));
      }),
    ),
  );
  const count = await tabs[0]!.evaluate(async () =>
    (await (window as unknown as TestWindow).checkinTest.openStore("a"))!.get("count"),
  );
  expect(count).toBe(50);
});

test("a tab hears of the changes of another tab, until it stops", async ({ context }) => {
  const [own, other] = [await context.newPage(), await context.newPage()];
  for (const tab of [own, other]) await visit(tab);
  const change = (tab: Page, name: string) =>
    tab.evaluate(async (value) => {
      const store = (await (window as unknown as TestWindow).checkinTest.openStore("a"))!;
      // Nothing changes here, so no tab must hear of it.
      await store.update("name", (before) => before);
      await store.update("name", () => value);
    }, name);
  const changes = () => own.evaluate(() => (window as unknown as TestWindow).changes);

  await own.evaluate(async () => {
    const target = window as unknown as TestWindow & { stop: () => void };
    const store = (await target.checkinTest.openStore("a"))!;
    target.changes = 0;
    target.stop = store.watch(() => target.changes++);
    // Its own change must not count.
    await store.update("name", () => "Bob");
  });
  await change(other, "Ada");
  await expect.poll(changes).toBe(1);

  await own.evaluate(async () => {
    const target = window as unknown as TestWindow & { stop: () => void };
    target.stop();
    // A second listener proves that the next change has arrived.
    target.changes = 0;
    (await target.checkinTest.openStore("a"))!.watch(() => (target.changes += 10));
  });
  await change(other, "Grace");
  await expect.poll(changes).toBe(10);
});

test("asking to keep the data gives an answer", async ({ page, browserName }) => {
  // Firefox asks the person, and the answer waits for that.
  test.skip(browserName === "firefox", "Firefox opens a prompt");
  await visit(page);
  const kept = await page.evaluate(async () =>
    (await (window as unknown as TestWindow).checkinTest.openStore("a"))!.persist(),
  );
  expect(typeof kept).toBe("boolean");
});

test("there is no store when IndexedDB cannot be reached", async ({ page }) => {
  await refuseStorage(page);
  await visit(page);
  expect(await page.evaluate(() => (window as unknown as TestWindow).checkinTest.openStore("a"))).toBeNull();
});

test("there is no store when the database does not open", async ({ page }) => {
  await visit(page);
  const store = await page.evaluate(async () => {
    // A newer version makes the browser refuse the database.
    await new Promise((resolve, reject) => {
      const request = indexedDB.open("checkin:a", 99);
      request.onsuccess = () => resolve(request.result.close());
      request.onerror = () => reject(request.error);
    });
    return (window as unknown as TestWindow).checkinTest.openStore("a");
  });
  expect(store).toBeNull();
});
