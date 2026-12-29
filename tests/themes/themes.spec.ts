// Each theme of Quarto and each preset of Atelier. CI runs it when the interface changes: `npm run test:themes`.
import { expect, type Locator, type Page, test } from "@playwright/test";
import { checkControls, joinAndAskForHelp, openAreas, panel } from "../browser/checks";
import { newLinkedSession, newSession } from "../browser/trainer";
import { sites } from "./list.mjs";

const place = { title: "Data import", path: "/x.html", heading: "Exercise 3" };

/** A session with six people: two ask for help, one is paused, one sent a message. */
async function openTrainer(page: Page): Promise<void> {
  const session = await newLinkedSession();
  const modules = [{ title: "One", opened: 1, total: 2 }];
  for (const [index, name] of ["Alice", "Bob", "Cleo", "Dana", "Emil", "Fadia"].entries()) {
    await session.add({
      name,
      place,
      progress: { modules, boxes: { ticked: index % 5, total: 4 } },
      paused: name === "Emil",
      help: index < 2 ? { id: crypto.randomUUID(), openedAt: Date.now() - index * 60_000, place } : null,
      messages: name === "Bob" ? [{ id: crypto.randomUUID(), text: "Error: object not found", sentAt: Date.now(), place }] : [],
    });
  }
  await page.goto(session.trainerLink("trainer.html"));
  await expect(page.getByRole("rowheader")).toHaveCount(6);
}

/** Each screen returns the part of the page whose controls are measured. */
const SCREENS: { name: string; prepare(page: Page): Promise<Locator> }[] = [
  {
    name: "panel",
    async prepare(page) {
      const session = await newSession();
      await joinAndAskForHelp(page, session.joinLink("index.html"));
      await openAreas(panel(page));
      return panel(page);
    },
  },
  {
    name: "start-form",
    async prepare(page) {
      await page.goto("trainer.html");
      return page.locator(".checkin-trainer");
    },
  },
  {
    name: "trainer",
    async prepare(page) {
      await openTrainer(page);
      return page.locator(".checkin-trainer");
    },
  },
  {
    name: "session-panel",
    async prepare(page) {
      await openTrainer(page);
      await page.getByRole("button", { name: "Session", exact: true }).click();
      return panel(page);
    },
  },
  {
    name: "join-view",
    async prepare(page) {
      await openTrainer(page);
      await page.getByRole("button", { name: "Show the join link", exact: true }).click();
      return page.locator("dialog.checkin-join");
    },
  },
];

for (const site of sites) {
  test.describe(site.name, () => {
    // A relative link then keeps the folder of the site.
    test.use({ baseURL: `http://localhost:4173/${site.name}/` });

    for (const colorScheme of site.schemes) {
      for (const screen of SCREENS) {
        const name = [site.name, ...(site.schemes.length > 1 ? [colorScheme] : []), screen.name].join("-");
        test(name, async ({ browserName, page }) => {
          await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
          const scope = await screen.prepare(page);
          await expect(scope).toBeVisible();
          await page.screenshot({ path: `tests/themes/output/${name}.png` });
          await checkControls(page, scope, browserName);
        });
      }
    }
  });
}
