import { readFile } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { later, refuseStorage } from "./helpers";
import { newSession, RELAY } from "./trainer";

type Session = Awaited<ReturnType<typeof newSession>>;

let session: Session;

test.beforeEach(async ({ context }) => {
  session = await newSession();
  await context.clock.install();
});

const panel = (page: Page) => page.getByRole("dialog");
const launcher = (page: Page) => page.locator(".checkin-launcher");
const field = (page: Page, name: string) => panel(page).getByRole("textbox", { name });
const click = (page: Page, name: string) => panel(page).getByRole("button", { name, exact: true }).click();
const summary = (page: Page, title: string) => panel(page).locator("summary", { hasText: title });
const openArea = (page: Page, title: string) => summary(page, title).click();
const items = (page: Page) => panel(page).getByRole("listitem");
const facts = (page: Page) => panel(page).locator(".checkin-facts");
const fact = (page: Page, name: string) => facts(page).locator(`dt:text-is("${name}") + dd`);
const status = (page: Page) => panel(page).locator(".checkin-status");

async function open(page: Page, path = "/setup.html") {
  await page.goto(session.joinLink(path));
  await expect(panel(page)).toBeVisible();
}

async function join(page: Page, name = "Ada") {
  await open(page);
  await field(page, "Name").fill(name);
  await click(page, "Join");
  await expect(panel(page).getByRole("button", { name: "Leave" })).toBeVisible();
}

/** Lets the time of the page pass until the trainer reads this state. */
async function expectState(page: Page, expected: Record<string, unknown>) {
  await later(page, 5000, () => session.states())
    .toEqual([expect.objectContaining(expected)]);
}

test("without a join link or a session, there is no button and no request", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.url().startsWith(RELAY)) requests.push(request.url());
  });
  await page.goto("/setup.html");
  expect(await page.evaluate(() => window.quartoCheckin!.participant)).toBeNull();
  await expect(launcher(page)).toBeHidden();
  await page.clock.runFor(60_000);
  expect(requests).toEqual([]);
});

test("a join link opens an empty form, and Not now keeps the button", async ({ page }) => {
  await open(page);
  await expect(field(page, "Name")).toHaveValue("");
  await expect(panel(page).getByRole("checkbox")).toHaveCount(0);
  await click(page, "Not now");
  await expect(panel(page)).toBeHidden();
  await launcher(page).click();
  await expect(field(page, "Name")).toBeVisible();
  expect(await session.rows()).toEqual([]);
});

test("an empty or a long name is refused at the field", async ({ page }) => {
  await open(page);
  for (const name of ["  ", "a".repeat(61)]) {
    await field(page, "Name").fill(name);
    await click(page, "Join");
    await expect(field(page, "Name")).toHaveAttribute("aria-invalid", "true");
    await expect(field(page, "Name")).toHaveAccessibleDescription("Enter a name of 1 to 60 characters.");
  }
  expect(await session.rows()).toEqual([]);
});

test("a new name reaches the trainer", async ({ page }) => {
  await join(page);
  await openArea(page, "Your name");
  await field(page, "Name").fill("Grace");
  await click(page, "Change name");
  await expectState(page, { name: "Grace" });
});

test("a request for help is a note, and the closed button says the same", async ({ page }) => {
  await join(page);
  const help = panel(page).getByRole("button", { name: "I need help" });
  const cancel = panel(page).getByRole("button", { name: "Cancel request" });
  await help.press("Enter");
  await expect(panel(page).getByText("Waiting for the trainer")).toBeVisible();
  await expect(help).toBeHidden();
  await expect(cancel).toBeFocused();
  await expect(launcher(page)).toContainText("Waiting for the trainer");
  await expectState(page, { help: expect.anything() });
  const [state] = await session.states();
  await session.answer({ helpId: state!.help!.id, helpStatus: "seen", messagesSeen: [] });
  await later(page, 5000, () => launcher(page).textContent())
    .toContain("The trainer has seen your request");
  await expect(panel(page).getByText("The trainer has seen your request")).toBeVisible();
  await expect(cancel).toBeFocused();
  await cancel.press("Enter");
  await expect(help).toBeFocused();
});

test("a message shows Sent, then Seen, and can be deleted", async ({ page }) => {
  await join(page);
  await field(page, "Message to the trainer").fill("It fails");
  await click(page, "Send");
  const item = panel(page).getByRole("listitem");
  await expect(item).toContainText("Sent");
  await expect(item).toContainText("It fails");
  await expectState(page, { messages: [expect.objectContaining({ text: "It fails" })] });
  const [state] = await session.states();
  await session.answer({ helpId: null, helpStatus: null, messagesSeen: [state!.messages[0]!.id] });
  await later(page, 5000, () => item.textContent())
    .toContain("Seen");
  await item.getByRole("button", { name: "Delete" }).click();
  await expect(item).toHaveCount(0);
  await expectState(page, { messages: [] });
});

test("a message that is typed but not sent stays in the browser", async ({ page }) => {
  await join(page);
  await field(page, "Message to the trainer").fill("Not yet");
  // Another change goes to the relay, and the message does not go with it.
  await openArea(page, "Your name");
  await field(page, "Name").fill("Grace");
  await click(page, "Change name");
  await expectState(page, { name: "Grace", messages: [], help: null });
  await page.clock.runFor(60_000);
  await page.goto("/first.html");
  await expectState(page, { name: "Grace", place: expect.objectContaining({ title: "First module" }), messages: [], help: null });
});

test("markup in a name and a message stays text", async ({ page }) => {
  const markup = "<img src=x onerror=alert(1)>";
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => void dialogs.push(dialog.message()));
  await join(page, markup);
  await field(page, "Message to the trainer").fill(markup);
  await click(page, "Send");
  await expect(panel(page).getByRole("listitem")).toContainText(markup);
  await openArea(page, "Your name");
  await expect(field(page, "Name")).toHaveValue(markup);
  await openArea(page, "What your trainer sees");
  await expect(fact(page, "Name")).toHaveText(markup);
  await expect(panel(page).locator("img")).toHaveCount(0);
  expect(dialogs).toEqual([]);
});

test("a state that is too large is refused, and the text stays", async ({ page }) => {
  await join(page);
  const text = "漢".repeat(2000);
  const items = panel(page).getByRole("listitem");
  const error = panel(page).getByText("This is too much to send. Delete a message first.");
  for (let count = 0; count < 20 && !(await error.isVisible()); count++) {
    await field(page, "Message to the trainer").fill(text);
    await click(page, "Send");
    await expect(error.or(items.nth(count))).toBeVisible();
  }
  await expect(error).toBeVisible();
  await expect(field(page, "Message to the trainer")).toHaveValue(text);
});

test("with storage refused, the panel says why, and offers no Join", async ({ page }) => {
  await refuseStorage(page);
  await open(page);
  await expect(panel(page)).toContainText("Your browser does not let this site store data");
  await expect(panel(page).getByRole("button", { name: "Join", exact: true })).toBeHidden();
  await expect(panel(page).getByRole("textbox")).toHaveCount(0);
});

test("What your trainer sees tells the content in words", async ({ page }) => {
  await join(page);
  await page.getByRole("main").getByRole("checkbox").first().check();
  await click(page, "I need help");
  await field(page, "Message to the trainer").fill("It fails");
  await click(page, "Send");
  await field(page, "Message to the trainer").fill("Still failing");
  await click(page, "Send");
  await expectState(page, {
    help: expect.anything(),
    messages: [expect.anything(), expect.anything()],
    progress: expect.objectContaining({ boxes: expect.objectContaining({ ticked: 1 }) }),
  });
  await openArea(page, "What your trainer sees");

  const [shared] = await session.states();
  const { title } = shared!.place!;
  await expect(fact(page, "Name")).toHaveText("Ada");
  await expect(fact(page, "Page")).toContainText(title);
  await expect(fact(page, "Boxes")).toHaveText(`1 of ${shared!.progress!.boxes.total}`);
  await expect(fact(page, "Modules")).toHaveText(new RegExp(`^\\d+ of ${shared!.progress!.modules.length}$`));
  await expect(fact(page, "Request for help")).toContainText(`sent from`);
  await expect(fact(page, "Request for help")).toContainText(title);
  for (const text of ["It fails", "Still failing"]) {
    const message = facts(page).locator("dd", { hasText: text });
    await expect(message).toContainText("sent from");
    await expect(message).toContainText(title);
  }

  const [row] = await session.rows();
  await expect(fact(page, "Last change")).toHaveText(/^\d+ \w+ at \d\d:\d\d$/);
  await expect(fact(page, "“quiet” mark")).toHaveText(/^Shown from \d+ \w+ at \d\d:\d\d, if nothing changes\.$/);
  await expect(fact(page, "Short code")).toContainText(`A short code that starts with ${row!.participantId.slice(0, 2)},`);

  await click(page, "Pause sharing");
  await expect(fact(page, "“quiet” mark")).toHaveText("Not while sharing is paused.");
  for (const name of ["Page", "Boxes", "Modules"]) await expect(fact(page, name)).toHaveText("Not shared");
  await expect(fact(page, "Request for help")).toContainText(title);
  await expect(facts(page).locator("dd", { hasText: "It fails" })).toContainText(title);

  await expectState(page, { paused: true });
  const downloading = page.waitForEvent("download");
  await click(page, "Download my data");
  const file = await readFile(await (await downloading).path(), "utf8");
  const [state] = await session.states();
  expect({ ...JSON.parse(file), sentAt: 0 }).toEqual({ ...state, sentAt: 0 });
});

test("an open area stays open after an update", async ({ page }) => {
  await join(page);
  await field(page, "Message to the trainer").fill("It fails");
  await click(page, "Send");
  await expectState(page, { messages: [expect.anything()] });
  await openArea(page, "Your name");
  await field(page, "Name").fill("Gra");
  const [state] = await session.states();
  await session.answer({ helpId: null, helpStatus: null, messagesSeen: [state!.messages[0]!.id] });
  await later(page, 5000, () => items(page).textContent())
    .toContain("Seen");
  await expect(field(page, "Name")).toBeVisible();
  await expect(field(page, "Name")).toHaveValue("Gra");
});

test("closing the panel takes back the question", async ({ page }) => {
  await join(page);
  await click(page, "Leave");
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
  await launcher(page).click();
  await expect(panel(page).getByRole("button", { name: "Leave", exact: true })).toBeVisible();
  await expect(panel(page).getByText("Leave the session?")).toBeHidden();
});

for (const viewport of [
  { width: 640, height: 320 },
  { width: 320, height: 256 },
]) {
  test(`a phone on its side reaches every control at ${viewport.width} by ${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await join(page);
    await field(page, "Message to the trainer").fill("It fails");
    await click(page, "Send");
    await expect(items(page)).toHaveCount(1);
    await openArea(page, "How your data is used");
    await expect(panel(page).locator(".checkin-notice")).toBeVisible();
    const overflow = await panel(page)
      .locator(".checkin-body")
      .evaluate((body) => body.scrollWidth - body.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });
}

test("a long name does not break the head", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await join(page, "a".repeat(60));
  await expect(panel(page).getByRole("heading", { name: "a".repeat(60) })).toBeVisible();
  const overflow = await panel(page).evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await expect(panel(page).getByRole("button", { name: "Close" })).toBeInViewport({ ratio: 1 });
});

test("Leave asks once, then the relay has no row", async ({ page }) => {
  await join(page);
  await click(page, "Leave");
  await expect(panel(page)).toContainText("Leave the session?");
  await expect(panel(page)).toContainText("Your name, messages and progress are deleted.");
  await click(page, "Stay");
  expect(await session.rows()).toHaveLength(1);
  await click(page, "Leave");
  await click(page, "Yes, leave");
  await expect(panel(page)).toBeHidden();
  await expect(launcher(page)).toBeHidden();
  expect(await session.rows()).toEqual([]);
});

test("a participant that was stored without the time of the last state shows no time", async ({ page }) => {
  await join(page);
  await page.evaluate(async () => {
    const done = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const [{ name }] = (await indexedDB.databases()) as [IDBDatabaseInfo];
    const database = await done(indexedDB.open(name!));
    const records = () => database.transaction("records", "readwrite").objectStore("records");
    const { deliveredAt, ...stored } = await done(records().get("participant"));
    await done(records().put(stored, "participant"));
    database.close();
  });
  await page.reload();
  await launcher(page).click();
  await openArea(page, "What your trainer sees");
  await expect(fact(page, "Name")).toHaveText("Ada");
  await expect(facts(page)).not.toContainText("Last change");
  await expect(facts(page)).not.toContainText("“quiet” mark");
});

test("paused, offline and over each have their own text", async ({ context, page }) => {
  await join(page);
  await click(page, "Pause sharing");
  await expect(status(page)).toHaveText("Paused");
  await expect(panel(page)).toContainText("Your trainer no longer sees where you are or your boxes.");
  await click(page, "Resume sharing");
  await expect(status(page)).toHaveText("Sharing");
  await context.route(`${RELAY}/**`, (route) => route.abort());
  await click(page, "I need help");
  await expect(panel(page)).toContainText("Offline. Your changes wait in this browser");
  await context.unroute(`${RELAY}/**`);
  await session.end();
  await later(page, 20_000, () => panel(page).textContent())
    .toContain("The session is over");
  await click(page, "OK");
  await expect(launcher(page)).toBeHidden();
});

test("a person that the trainer removes is told so", async ({ context, page }) => {
  await join(page);
  await context.route(`${RELAY}/**`, (route) =>
    route.fulfill({
      status: 403,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "http://localhost:4173" },
      body: JSON.stringify({ relay: "checkin", code: "blocked", message: "Blocked." }),
    }),
  );
  await click(page, "I need help");
  await expect(panel(page)).toContainText("The trainer removed you from the session");
});

test("the keyboard enters and leaves the panel", async ({ page }) => {
  await open(page);
  await expect(field(page, "Name")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
  await expect(launcher(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(field(page, "Name")).toBeFocused();
});

/** The controls of the page that the closed button lies over. */
const coveredControls = (page: Page) =>
  page.evaluate(() => {
    const button = document.querySelector(".checkin-launcher")!.getBoundingClientRect();
    const controls = ".page-navigation a, #quarto-back-to-top, .atelier-bar, .quarto-title-breadcrumbs a";
    return [...document.querySelectorAll(controls)]
      .filter((control) => {
        const box = control.getBoundingClientRect();
        return (
          box.width > 0 &&
          box.left < button.right &&
          box.right > button.left &&
          box.top < button.bottom &&
          box.bottom > button.top
        );
      })
      .map((control) => control.outerHTML);
  });

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
]) {
  test(`the button covers no control at ${viewport.width} by ${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await join(page);
    // The button is at its widest while a request waits.
    await click(page, "I need help");
    await click(page, "Close");
    await expect(launcher(page)).toContainText("Waiting for the trainer");
    // A short page, before any scroll.
    await expect(page.locator(".page-navigation a").first()).toBeVisible();
    expect(await coveredControls(page)).toEqual([]);
    // Back to top shows at the end of a long page. A smooth scroll can stop short of it.
    await page.evaluate(() => {
      const space = Object.assign(document.createElement("div"), { style: "height: 3000px" });
      document.querySelector("main")!.append(space);
      scrollTo({ top: document.body.scrollHeight, behavior: "instant" });
    });
    await expect(page.locator("#quarto-back-to-top")).toBeVisible();
    expect(await coveredControls(page)).toEqual([]);
    const size = await launcher(page).boundingBox();
    expect(size!.height).toBeGreaterThanOrEqual(24);
  });
}

test("a label of two lines covers no control", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await join(page);
  await click(page, "I need help");
  await click(page, "Close");
  // Wide letters, as a longer language or the fonts of some systems give.
  await page.addStyleTag({ content: ".checkin-launcher { letter-spacing: 0.2em; }" });
  await expect.poll(async () => (await launcher(page).boundingBox())!.height).toBeGreaterThan(50);
  await page.evaluate(() => {
    const space = Object.assign(document.createElement("div"), { style: "height: 3000px" });
    document.querySelector("main")!.append(space);
    scrollTo({ top: document.body.scrollHeight, behavior: "instant" });
  });
  await expect(page.locator("#quarto-back-to-top")).toBeVisible();
  expect(await coveredControls(page)).toEqual([]);
});

const refuse = (context: BrowserContext, status: number, code: string) =>
  context.route(`${RELAY}/**`, (route) =>
    route.fulfill({
      status,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "http://localhost:4173" },
      body: JSON.stringify({ relay: "checkin", code, message: "Refused." }),
    }),
  );

test("a relay that does not answer or refuses is told in the words of the page", async ({ context, page }) => {
  await open(page);
  await context.route(`${RELAY}/**`, (route) => route.abort());
  await field(page, "Name").fill("Ada");
  await click(page, "Join");
  await expect(panel(page).getByRole("alert")).toHaveText("The relay did not answer. Check your connection, then try again.");
  await context.unroute(`${RELAY}/**`);
  await refuse(context, 409, "full");
  await click(page, "Join");
  await expect(panel(page).getByRole("alert")).toHaveText("The session cannot take more participants. Tell your trainer.");
});

async function expectAccessible(page: Page) {
  expect((await new AxeBuilder({ page }).include(".checkin-ui").analyze()).violations).toEqual([]);
}

for (const colorScheme of ["light", "dark"] as const) {
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 390, height: 844 },
  ]) {
    const where = `in ${colorScheme} at ${viewport.width} px`;
    test.describe(where, () => {
      test.use({ colorScheme, viewport, reducedMotion: "reduce" });

      test(`axe finds nothing in each state of a session ${where}`, async ({ context, page }) => {
        await open(page);
        await expectAccessible(page);
        await join(page);
        await field(page, "Message to the trainer").fill("It fails");
        await click(page, "Send");
        for (const area of ["Your name", "What your trainer sees", "How your data is used"]) await openArea(page, area);
        await expectAccessible(page);
        await click(page, "I need help");
        await expectAccessible(page);
        await expectState(page, { help: expect.anything() });
        const [state] = await session.states();
        await session.answer({ helpId: state!.help!.id, helpStatus: "seen", messagesSeen: [state!.messages[0]!.id] });
        await later(page, 5000, () => panel(page).textContent())
          .toContain("The trainer has seen your request");
        await expectAccessible(page);
        await click(page, "Leave");
        await expectAccessible(page);
        await click(page, "Stay");
        await click(page, "Pause sharing");
        await expect(status(page)).toHaveText("Paused");
        await expectAccessible(page);
        await context.route(`${RELAY}/**`, (route) => route.abort());
        await click(page, "Resume sharing");
        await expect(status(page)).toHaveText("Offline");
        await expectAccessible(page);
        await context.unroute(`${RELAY}/**`);
        await session.end();
        await later(page, 20_000, () => panel(page).textContent())
          .toContain("The session is over");
        await expectAccessible(page);
      });

      test(`axe finds nothing for a removed person ${where}`, async ({ context, page }) => {
        await join(page);
        await refuse(context, 403, "blocked");
        await click(page, "I need help");
        await expect(panel(page)).toContainText("The trainer removed you");
        await expectAccessible(page);
      });

      test(`axe finds nothing when joining is closed ${where}`, async ({ context, page }) => {
        await context.route(`${RELAY}/sessions/*`, async (route) => {
          const response = await route.fetch();
          await route.fulfill({ response, json: { ...(await response.json()), joining: false } });
        });
        await open(page);
        await expect(panel(page)).toContainText("The trainer has closed joining.");
        await expectAccessible(page);
      });

      test(`axe finds nothing with storage refused ${where}`, async ({ page }) => {
        await refuseStorage(page);
        await open(page);
        await expectAccessible(page);
      });
    });
  }
}

test("a new status is announced once", async ({ page }) => {
  await join(page);
  await page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(window, { announced: seen });
    const region = document.querySelector(".checkin-ui [role=status]")!;
    new MutationObserver(() => seen.push(region.textContent!)).observe(region, {
      childList: true,
      characterData: true,
      subtree: true,
    });
  });
  await click(page, "I need help");
  await expectState(page, { help: expect.anything() });
  // The next question to the relay changes nothing. One long jump would time out a request on its way.
  let answers = 0;
  page.on("response", (response) => {
    if (response.request().method() === "GET" && response.url().includes("/participants/")) answers++;
  });
  await later(page, 5000, async () => answers).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as unknown as { announced: string[] }).announced)).toEqual([
    "Waiting for the trainer",
  ]);
});

test("a message that becomes seen keeps the focus on its Delete button", async ({ page }) => {
  await join(page);
  await field(page, "Message to the trainer").fill("It fails");
  await click(page, "Send");
  await expectState(page, { messages: [expect.objectContaining({ text: "It fails" })] });
  const remove = panel(page).getByRole("button", { name: "Delete" });
  await remove.focus();
  const [state] = await session.states();
  await session.answer({ helpId: null, helpStatus: null, messagesSeen: [state!.messages[0]!.id] });
  await later(page, 5000, () => panel(page).getByRole("listitem").textContent())
    .toContain("Seen");
  await expect(remove).toBeFocused();
});

test("dismissing an ended session does not announce Sharing", async ({ page }) => {
  await join(page);
  await session.end();
  await click(page, "I need help");
  await expect(panel(page)).toContainText("The session is over");
  await click(page, "OK");
  await expect(page.locator(".checkin-ui [role=status]")).toHaveText(["", ""]);
});
