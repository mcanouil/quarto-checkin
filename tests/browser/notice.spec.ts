import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import type { CheckinConfig } from "../../src/browser/config";
import { newSession } from "./trainer";

// One piece of text for each item of "Notice" in the specification.
const items = {
  en: ["Controller", "Contact", "Purpose", "Legal basis", "What is sent", "Cloudflare", "also outside the European Union", "United States", "30 days", "Your rights", "supervisory authority", "optional", "No automated decision"],
  fr: ["Responsable du traitement", "Contact", "Finalité", "Base légale", "Ce qui est envoyé", "Cloudflare", "aussi hors de l’Union européenne", "États-Unis", "30 jours", "Vos droits", "autorité de contrôle", "facultative", "Aucune décision automatisée"],
  de: ["Verantwortlicher", "Kontakt", "Zweck", "Rechtsgrundlage", "Was gesendet wird", "Cloudflare", "auch außerhalb der Europäischen Union", "Vereinigten Staaten", "30 Tage", "Ihre Rechte", "Aufsichtsbehörde", "freiwillig", "Keine automatisierte Entscheidung"],
  es: ["Responsable del tratamiento", "Contacto", "Finalidad", "Base jurídica", "Qué se envía", "Cloudflare", "también fuera de la Unión Europea", "Estados Unidos", "30 días", "Sus derechos", "autoridad de control", "voluntaria", "Ninguna decisión automatizada"],
};

const names = {
  en: { details: "How your data is used", join: "Join", myData: "What your trainer sees", download: "Download my data" },
  fr: { details: "Comment vos données sont utilisées", join: "Rejoindre", myData: "Ce que voit votre formateur", download: "Télécharger mes données" },
  de: { details: "Wie Ihre Daten verwendet werden", join: "Teilnehmen", myData: "Was gesehen wird", download: "Meine Daten herunterladen" },
  es: { details: "Cómo se usan sus datos", join: "Unirse", myData: "Lo que ve su formador", download: "Descargar mis datos" },
};

/** The interface text of one language, as checkin.lua writes it. */
function textOf(language: string): Record<string, string> {
  const file = language === "en" ? "_language.yml" : `_language-${language}.yml`;
  const lines = readFileSync(`_extensions/checkin/${file}`, "utf8").split("\n");
  return Object.fromEntries(
    lines.flatMap((line) => {
      const match = /^checkin-([\w-]+): "(.*)"$/.exec(line);
      return match ? [[match[1]!, match[2]!]] : [];
    }),
  );
}

async function show(page: Page, language: keyof typeof items, privacy: Partial<CheckinConfig["privacy"]> = {}) {
  const session = await newSession();
  // Added first, so it runs before the extension reads the options.
  await page.addInitScript(
    ([text, privacy]) => {
      document.addEventListener("DOMContentLoaded", () => {
        const element = document.getElementById("checkin-config")!;
        const config = JSON.parse(element.textContent!) as CheckinConfig;
        config.text = text;
        config.privacy = { ...config.privacy, ...privacy };
        element.textContent = JSON.stringify(config);
      });
    },
    [textOf(language), privacy] as const,
  );
  await page.goto(session.joinLink("/setup.html"));
  const panel = page.getByRole("dialog");
  await panel.locator("summary", { hasText: names[language].details }).click();
  return { panel, notice: panel.locator(".checkin-notice") };
}

test("the four languages have the same keys", () => {
  const keys = Object.keys(textOf("en")).sort();
  for (const language of ["fr", "de", "es"]) expect(Object.keys(textOf(language)).sort()).toEqual(keys);
});

for (const language of ["en", "fr", "de", "es"] as const) {
  test(`the notice has every item in ${language}`, async ({ page }) => {
    const { notice } = await show(page, language);
    for (const item of items[language]) await expect(notice).toContainText(item);
    await expect(notice).toContainText("Example Training");
    await expect(notice).toContainText("privacy@example.org");
    await expect(notice.getByRole("link")).toHaveAttribute("href", "https://www.cloudflare.com/cloudflare-customer-dpa/");
    await expect(notice).not.toContainText("{");
    for (const label of [names[language].myData, names[language].download]) await expect(notice).toContainText(label);
    await expect(notice.page().locator(`summary:has-text("${names[language].myData}")`)).toBeAttached();
    await expect(notice.page().locator(`button:text-is("${names[language].download}")`)).toBeAttached();
  });
}

test("the officer, the policy and the interests show only when set", async ({ page }) => {
  const { notice } = await show(page, "en");
  for (const item of ["Data protection officer", "Privacy policy", "Interests pursued"]) {
    await expect(notice).not.toContainText(item);
  }
  const set = await show(page, "en", {
    legalBasis: "legitimate-interests",
    interests: "Helping people",
    dpo: "dpo@example.org",
    policyUrl: "https://example.org/privacy",
  });
  for (const item of ["Data protection officer", "dpo@example.org", "Privacy policy", "Helping people"]) {
    await expect(set.notice).toContainText(item);
  }
});

test("the notice stays available after joining", async ({ page }) => {
  const { panel } = await show(page, "en");
  await panel.getByRole("textbox", { name: "Name" }).fill("Ada");
  await panel.getByRole("button", { name: "Join", exact: true }).click();
  await expect(panel.getByRole("button", { name: "Leave" })).toBeVisible();
  await expect(panel.locator(".checkin-notice")).toContainText("Your rights");
});
