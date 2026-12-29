// What each theme must pass, in the tests of CI and in the theme check.
import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page } from "@playwright/test";
import { contrastOf, contrastOfBox } from "./contrast";

export const panel = (page: Page) => page.locator("dialog.checkin-side");

export async function join(page: Page, link: string): Promise<void> {
  await page.goto(link);
  await panel(page).getByRole("textbox", { name: "Name" }).fill("Ada");
  await panel(page).getByRole("button", { name: "Join", exact: true }).click();
}

export async function joinAndAskForHelp(page: Page, link: string): Promise<void> {
  await join(page, link);
  await panel(page).getByRole("button", { name: "I need help", exact: true }).click();
  await expect(panel(page).getByRole("button", { name: "Cancel request" })).toBeVisible();
}

/** Safari goes to buttons only with the Alt key. */
export const tabKey = (browserName: string) => (browserName === "webkit" ? "Alt+Tab" : "Tab");

/** Opens each area, so that its controls are checked too. */
export async function openAreas(scope: Locator): Promise<void> {
  const closed = scope.locator("details:not([open]) > summary");
  while ((await closed.count()) > 0) await closed.first().click();
}

/**
 * Runs axe on our elements, then measures each control at rest, on hover, on press and with the keyboard focus.
 * axe measures neither borders nor these states. The page must ask for reduced motion, so that a colour is final at once.
 */
export async function checkControls(page: Page, scope: Locator, browserName: string): Promise<void> {
  const { violations } = await new AxeBuilder({ page }).include(".checkin-ui").analyze();
  expect.soft(violations.map(({ id, nodes }) => `${id}: ${nodes.map((node) => node.target).join(", ")}`)).toEqual([]);

  // The marks of an earlier check on the same page.
  await page.locator("[data-check]").evaluateAll((marked) => marked.forEach((element) => element.removeAttribute("data-check")));
  const controls = await scope.locator("button, input, textarea, select, summary").filter({ visible: true }).all();
  expect(controls.length).toBeGreaterThan(0);
  const names: string[] = [];
  for (const [index, control] of controls.entries()) {
    const { name, bordered, box, unavailable } = await control.evaluate((element, index) => {
      element.setAttribute("data-check", String(index));
      return {
        name: `${element.tagName.toLowerCase()} "${element.textContent?.trim() || element.getAttribute("aria-label") || element.getAttribute("name") || ""}"`,
        // It has no text, and its edge and its tick are measured on their own.
        box: element.matches("[type=checkbox], [type=radio]"),
        bordered: !element.matches("summary, .checkin-quiet, [type=checkbox], [type=radio]"),
        unavailable: element.getAttribute("aria-disabled") === "true",
      };
    }, index);
    names.push(name);
    const readable = async (state: string) => {
      const { text, border } = await contrastOf(control);
      if (!box) expect.soft(text, `text of ${name}, ${state}`).toBeGreaterThanOrEqual(4.5);
      if (bordered) expect.soft(border, `border of ${name}, ${state}`).toBeGreaterThanOrEqual(3);
    };

    await control.scrollIntoViewIfNeeded();
    await page.mouse.move(1, 1);
    await readable("at rest");
    if (box) await checkBox(control, name);
    if (unavailable) continue;
    await control.hover();
    await readable("on hover");
    await page.mouse.down();
    await readable("on press");
    // The control is let go outside, so that it does not run.
    await page.mouse.move(1, 1);
    await page.mouse.up();
  }
  await checkFocus(page, names, browserName);
}

/** The edge shows against the page, and the tick shows in the box. The box is left as it was. */
export async function checkBox(control: Locator, name: string): Promise<void> {
  const before = await control.isChecked();
  for (const ticked of [!before, before]) {
    await control.setChecked(ticked);
    await control.page().mouse.move(1, 1);
    const { edge, mark } = await contrastOfBox(control);
    const state = ticked ? "ticked" : "not ticked";
    expect.soft(edge, `edge of ${name}, ${state}`).toBeGreaterThanOrEqual(3);
    if (ticked) expect.soft(mark, `tick of ${name}`).toBeGreaterThanOrEqual(3);
    else expect.soft(mark, `inside of ${name}, ${state}`).toBeLessThan(1.5);
  }
}

/** Walks the controls with the Tab key, as a person does, and measures each outline. */
async function checkFocus(page: Page, names: string[], browserName: string): Promise<void> {
  const tab = tabKey(browserName);
  const missed = new Set(names.keys());
  await page.locator('[data-check="0"]').focus();
  await page.keyboard.press(`Shift+${tab}`);
  // Room for the elements of the page that are between two controls of a panel that is not modal.
  for (let press = 0; press < names.length + 60 && missed.size > 0; press++) {
    await page.keyboard.press(tab);
    const index = await page.evaluate(() => document.activeElement?.getAttribute("data-check"));
    if (index === null || index === undefined || !missed.delete(Number(index))) continue;
    const { outline } = await contrastOf(page.locator(`[data-check="${index}"]`));
    expect.soft(outline, `focus outline of ${names[Number(index)]}`).toBeGreaterThanOrEqual(3);
  }
  expect.soft([...missed].map((index) => names[index]), "controls that the Tab key does not reach").toEqual([]);
}
