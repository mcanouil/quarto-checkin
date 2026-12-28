import { readFile } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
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
  await expect(page.locator(".checkin-ui")).toBeAttached();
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
  await field(page, "Name").fill("Grace");
  await click(page, "Change name");
  await expectState(page, { name: "Grace" });
});

test("the help button and the closed button say the same", async ({ page }) => {
  await join(page);
  await click(page, "I need help");
  await expect(panel(page).getByRole("button", { name: "Waiting for the trainer" })).toBeVisible();
  await expect(launcher(page)).toContainText("Waiting for the trainer");
  await expectState(page, { help: expect.anything() });
  const [state] = await session.states();
  await session.answer({ helpId: state!.help!.id, helpStatus: "seen", messagesSeen: [] });
  await later(page, 5000, () => launcher(page).textContent())
    .toContain("The trainer has seen your request");
  await expect(panel(page).getByRole("button", { name: "The trainer has seen your request" })).toBeVisible();
  await click(page, "Cancel request");
  await expect(panel(page).getByRole("button", { name: "I need help" })).toBeVisible();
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
  await expect(field(page, "Name")).toHaveValue(markup);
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

test("My data shows and downloads what the trainer reads", async ({ page }) => {
  await join(page);
  await field(page, "Message to the trainer").fill("It fails");
  await click(page, "Send");
  await expectState(page, { messages: [expect.objectContaining({ text: "It fails" })] });
  await click(page, "My data");
  await expect(panel(page).locator("pre")).toContainText('"It fails"');
  const downloading = page.waitForEvent("download");
  await click(page, "Download");
  const file = await readFile(await (await downloading).path(), "utf8");
  const [state] = await session.states();
  expect({ ...JSON.parse(file), sentAt: 0 }).toEqual({ ...state, sentAt: 0 });
});

test("Leave asks once, then the relay has no row", async ({ page }) => {
  await join(page);
  await click(page, "Leave");
  await expect(panel(page)).toContainText("Leave and delete your data?");
  await click(page, "Cancel");
  expect(await session.rows()).toHaveLength(1);
  await click(page, "Leave");
  await click(page, "Yes, leave");
  await expect(panel(page)).toBeHidden();
  await expect(launcher(page)).toBeHidden();
  expect(await session.rows()).toEqual([]);
});

test("paused, offline and over each have their own text", async ({ context, page }) => {
  await join(page);
  await click(page, "Pause sharing");
  await expect(panel(page)).toContainText("Sharing is paused");
  await click(page, "Resume sharing");
  await expect(panel(page)).toContainText("Sharing ✓");
  await context.route(`${RELAY}/**`, (route) => route.abort());
  await click(page, "I need help");
  await expect(panel(page)).toContainText("Offline. Your changes wait in this browser");
  await context.unroute(`${RELAY}/**`);
  await session.end();
  await later(page, 20_000, () => panel(page).textContent())
    .toContain("The session is over");
  await click(page, "Dismiss");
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

for (const colorScheme of ["light", "dark"] as const) {
  test(`axe finds nothing in ${colorScheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    const check = async () =>
      expect((await new AxeBuilder({ page }).include(".checkin-ui").analyze()).violations).toEqual([]);
    await open(page);
    await check();
    await join(page);
    await field(page, "Message to the trainer").fill("It fails");
    await click(page, "Send");
    await click(page, "My data");
    await click(page, "Details");
    await check();
  });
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
  await click(page, "Dismiss");
  await expect(page.locator(".checkin-ui [role=status]")).toHaveText(["", ""]);
});
