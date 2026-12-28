// The hard cases of the themes. `npm run test:themes` has all of them.
import { expect, type Page, test } from "@playwright/test";
import { checkControls, joinAndAskForHelp, openAreas, panel } from "./checks";
import { newSession } from "./trainer";

async function open(page: Page, theme: string) {
  const session = await newSession();
  await joinAndAskForHelp(page, session.joinLink(`/theme-${theme}.html`));
  await openAreas(panel(page));
}

const paper = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);

for (const theme of ["morph", "quartz", "none"]) {
  test(`the panel is readable with the theme ${theme}`, async ({ browserName, page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page, theme);
    await checkControls(page, panel(page), browserName);
  });
}

test("the panel is readable with the colours of Atelier, in light and dark", async ({ browserName, page }) => {
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await open(page, "atelier");
  await checkControls(page, panel(page), browserName);
  const light = await paper(page);

  // The panel stays open while the scheme changes.
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await expect.poll(() => paper(page)).not.toBe(light);
  await checkControls(page, panel(page), browserName);
});

test("each button keeps a border with forced colours", async ({ browserName, page }) => {
  test.skip(browserName !== "chromium", "Only Chromium emulates forced colours.");
  await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" });
  await open(page, "morph");
  const borders = await panel(page)
    .locator("button")
    .filter({ visible: true })
    .evaluateAll((buttons) =>
      buttons.map((button) => {
        const { borderTopStyle, borderTopWidth, borderTopColor } = getComputedStyle(button);
        const clear = borderTopColor === "transparent" || /^rgba\(.*,\s*0\)$/.test(borderTopColor);
        return borderTopStyle !== "none" && parseFloat(borderTopWidth) > 0 && !clear;
      }),
    );
  expect(borders.length).toBeGreaterThan(0);
  expect(borders).not.toContain(false);
});

test("the panel does not move with reduced motion", async ({ browserName, page }) => {
  test.skip(browserName !== "chromium", "One browser is enough for a media query.");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page, "quartz");
  const moving = await page.locator(".checkin-ui *").evaluateAll((elements) =>
    elements.filter((element) => {
      const { animationName, transitionDuration } = getComputedStyle(element);
      return animationName !== "none" || transitionDuration.split(",").some((time) => parseFloat(time) > 0);
    }).length,
  );
  expect(moving).toBe(0);
});
