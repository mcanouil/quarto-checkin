// The shared look and the side panel, with the panel of the participant as the subject.
import { expect, type Locator, type Page, test } from "@playwright/test";
import { join as joinWith, panel, tabKey } from "./checks";
import { contrastOf } from "./contrast";
import { newSession } from "./trainer";

const launcher = (page: Page) => page.locator(".checkin-launcher");
const button = (page: Page, name: string) => panel(page).getByRole("button", { name, exact: true });
const message = (page: Page) => panel(page).getByRole("textbox", { name: "Message to the trainer" });
// Not `main a`, because Quarto 1.11 puts its hidden "Back to top" link there.
const courseLink = (page: Page) => page.locator(".page-navigation a").first();
const isModal = (page: Page) => panel(page).evaluate((element) => element.matches(":modal"));

async function join(page: Page) {
  const session = await newSession();
  await joinWith(page, session.joinLink("/setup.html"));
  await expect(button(page, "Leave")).toBeVisible();
}

test("the panel is not modal above 700 px, and the course stays usable", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await join(page);
  expect(await isModal(page)).toBe(false);
  const box = page.getByRole("main").getByRole("checkbox").first();
  await box.click();
  await expect(box).toBeChecked();
  await expect(panel(page)).toBeVisible();

  await page.setViewportSize({ width: 700, height: 800 });
  await expect.poll(() => isModal(page)).toBe(true);
  await expect.poll(() => panel(page).boundingBox()).toEqual({ x: 0, y: 0, width: 700, height: 800 });
});

test("turning a tablet keeps the typed text, the focus and the scroll position", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 400 });
  await join(page);
  await message(page).fill("Half a sen");
  await message(page).evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(4, 4));
  const body = panel(page).locator(".checkin-body");
  await body.evaluate((element) => (element.scrollTop = 60));
  const scrolled = await body.evaluate((element) => element.scrollTop);
  expect(scrolled).toBeGreaterThan(0);

  for (const [width, modal] of [[600, true], [1000, false]] as const) {
    await page.setViewportSize({ width, height: 400 });
    await expect.poll(() => isModal(page)).toBe(modal);
    await expect(message(page)).toHaveValue("Half a sen");
    await expect(message(page)).toBeFocused();
    expect(await message(page).evaluate((element: HTMLTextAreaElement) => element.selectionStart)).toBe(4);
    expect(await body.evaluate((element) => element.scrollTop)).toBe(scrolled);
  }
});

test("Escape in the course closes the panel and leaves the focus there", async ({ page }) => {
  await join(page);
  await courseLink(page).focus();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
  await expect(courseLink(page)).toBeFocused();
});

for (const width of [1280, 390]) {
  test(`Escape in the panel gives the focus back to the button at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await join(page);
    await message(page).focus();
    await page.keyboard.press("Escape");
    await expect(panel(page)).toBeHidden();
    await expect(launcher(page)).toBeFocused();
    await expect(launcher(page)).toHaveAttribute("aria-expanded", "false");
    await launcher(page).click();
    await expect(launcher(page)).toBeHidden();
    await expect(launcher(page)).toHaveAttribute("aria-expanded", "true");
    await expect(panel(page).getByRole("heading", { level: 2 }).first()).toBeFocused();
  });
}

test("a key that another part handled does not close the panel", async ({ page }) => {
  await join(page);
  await courseLink(page).evaluate((element) =>
    element.addEventListener("keydown", (event) => {
      if ((event as KeyboardEvent).key === "Escape") event.preventDefault();
    }),
  );
  await courseLink(page).focus();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeVisible();
});

test("Escape closes only the search", async ({ page }) => {
  // At this width, the search of Quarto opens over the page.
  await page.setViewportSize({ width: 900, height: 800 });
  await join(page);
  await courseLink(page).focus();
  await page.keyboard.press("/");
  const search = page.locator(".aa-DetachedOverlay");
  await expect(search).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(search).toHaveCount(0);
  await expect(panel(page)).toBeVisible();
  await courseLink(page).focus();
  await page.keyboard.press("Escape");
  await expect(panel(page)).toBeHidden();
});

const topOfPanel = (page: Page) => panel(page).evaluate((element) => Math.round(element.getBoundingClientRect().top));
const bottomOf = (page: Page, selector: string) =>
  page.locator(selector).evaluate((element) => Math.round(element.getBoundingClientRect().bottom));

test("the panel starts under the header", async ({ page }) => {
  // The header of the test site shows only below 992 px.
  await page.setViewportSize({ width: 900, height: 800 });
  await join(page);
  const header = await bottomOf(page, "#quarto-header");
  expect(header).toBeGreaterThan(20);
  await expect.poll(() => topOfPanel(page)).toBe(header);

  await page.evaluate(() => {
    document.querySelector("main")!.append(Object.assign(document.createElement("div"), { style: "height: 3000px" }));
    scrollTo({ top: 1500, behavior: "instant" });
  });
  await expect.poll(() => bottomOf(page, "#quarto-header")).toBeLessThanOrEqual(0);
  await expect.poll(() => topOfPanel(page)).toBe(0);
});

test("the panel starts under a bar that comes after the load", async ({ page }) => {
  await join(page);
  expect(await topOfPanel(page)).toBe(0);
  // Added while the panel is open, and not during a click, which would miss a button that moves.
  await page.evaluate(() => {
    const bar = document.createElement("nav");
    bar.className = "atelier-bar";
    bar.style.cssText = "position:sticky;top:0;height:56px";
    document.body.prepend(bar);
  });
  await expect.poll(() => topOfPanel(page)).toBe(56);
});

test("news is heard in both modes", async ({ page }) => {
  const inDialog = panel(page).getByRole("status").filter({ hasText: "Waiting for the trainer" });
  const inPage = page.locator(".checkin-ui > [role=status]");
  await page.setViewportSize({ width: 390, height: 800 });
  await join(page);
  await button(page, "I need help").click();
  await expect(inDialog).toHaveCount(1);
  await expect(inPage).toHaveText("");
  await button(page, "Cancel request").click();

  await page.setViewportSize({ width: 1280, height: 800 });
  await expect.poll(() => isModal(page)).toBe(false);
  await button(page, "I need help").click();
  await button(page, "Close").click();
  await expect(panel(page)).toBeHidden();
  await expect(inPage).toHaveText("Waiting for the trainer");
});

const look = (target: Locator) =>
  target.evaluate((element) => {
    const { backgroundColor, boxShadow, textDecorationLine, outlineStyle } = getComputedStyle(element);
    return [backgroundColor, boxShadow, textDecorationLine, outlineStyle].join(" | ");
  });

for (const colorScheme of ["light", "dark"] as const) {
  test(`each button reacts in ${colorScheme}`, async ({ browserName, page }) => {
    const tab = tabKey(browserName);
    // Without the transitions, a colour is final at once.
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await join(page);
    for (const [name, level] of [["I need help", "main"], ["Send", "neutral"], ["Leave", "quiet"]] as const) {
      const target = button(page, name);
      const readable = async (state: string) => {
        const { text, border } = await contrastOf(target);
        expect(text, `text of ${level}, ${state}`).toBeGreaterThanOrEqual(4.5);
        if (level === "neutral") expect(border, `border of ${level}, ${state}`).toBeGreaterThanOrEqual(3);
      };
      await target.scrollIntoViewIfNeeded();
      await page.mouse.move(5, 5);
      const rest = await look(target);
      await readable("at rest");

      await target.hover();
      expect(await look(target), `hover of ${level}`).not.toBe(rest);
      await readable("on hover");
      await page.mouse.down();
      await readable("on press");
      // The button is let go outside, so that it does not run.
      await page.mouse.move(5, 5);
      await page.mouse.up();

      // The focus shows only when the Tab key moved it.
      // WebKit on Linux ignores the next Shift+Tab on a button that was pressed and kept the focus.
      await target.evaluate((element: HTMLElement) => element.blur());
      await target.focus();
      await page.keyboard.press(`Shift+${tab}`);
      await page.keyboard.press(tab);
      await expect(target).toBeFocused();
      expect(await look(target), `focus of ${level}`).not.toBe(rest);
    }
  });
}

const corner = (page: Page) => button(page, "Send").evaluate((element) => getComputedStyle(element).borderTopLeftRadius);

test("corners follow the site", async ({ page }) => {
  // Added first, so it runs before the extension measures the buttons of the site.
  await page.addInitScript(() =>
    document.addEventListener("DOMContentLoaded", () => {
      const style = document.createElement("style");
      style.textContent = ".btn{border-radius:0!important}";
      document.head.append(style);
    }),
  );
  await join(page);
  expect(await corner(page)).toBe("0px");
});

test("without Bootstrap, corners and colours have their own values", async ({ page }) => {
  await page.route(/\/bootstrap\/bootstrap-(?!icons)[^/]*\.css/, (route) => route.abort());
  await join(page);
  expect(await corner(page)).toBe("6px");
  expect((await contrastOf(button(page, "I need help"))).text).toBeGreaterThanOrEqual(4.5);
});

test("without relative colours, text stays readable", async ({ page }) => {
  let replaced = false;
  await page.route(/checkin\.css/, async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replace(/@supports not ?\((?:[^()]|\([^()]*\))*\)/, () => {
      replaced = true;
      return "@supports (color:red)";
    });
    await route.fulfill({ response, body });
  });
  await join(page);
  expect(replaced).toBe(true);
  for (const name of ["I need help", "Send"]) {
    expect((await contrastOf(button(page, name))).text, name).toBeGreaterThanOrEqual(4.5);
  }
});

test("nothing moves with reduced motion", async ({ page }) => {
  const animation = () => panel(page).evaluate((element) => getComputedStyle(element).animationName);
  await join(page);
  expect(await animation()).not.toBe("none");
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await animation()).toBe("none");
});
