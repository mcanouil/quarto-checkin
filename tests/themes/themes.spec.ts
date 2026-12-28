// Each theme of Quarto and each preset of Atelier. Run by hand, with `npm run test:themes`.
import { expect, type Page, test } from "@playwright/test";
import { checkControls, joinAndAskForHelp, openAreas, panel } from "../browser/checks";
import { newSession } from "../browser/trainer";
import { sites } from "./list.mjs";

const SCREENS: { name: string; prepare(page: Page): Promise<void> }[] = [
  {
    name: "panel",
    async prepare(page) {
      const session = await newSession();
      await joinAndAskForHelp(page, session.joinLink("index.html"));
      await openAreas(panel(page));
    },
  },
];

for (const site of sites) {
  test.describe(site.name, () => {
    // A relative link then keeps the folder of the site.
    test.use({ baseURL: `http://localhost:4173/${site.name}/` });

    for (const colorScheme of site.schemes as ("light" | "dark")[]) {
      for (const screen of SCREENS) {
        const name = [site.name, ...(site.schemes.length > 1 ? [colorScheme] : []), screen.name].join("-");
        test(name, async ({ browserName, page }) => {
          await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
          await screen.prepare(page);
          await expect(panel(page)).toBeVisible();
          await page.screenshot({ path: `tests/themes/output/${name}.png` });
          await checkControls(page, panel(page), browserName);
        });
      }
    }
  });
}
