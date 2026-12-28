import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { countedKey, translator } from "../../src/browser/ui/text";

/** The language files hold one quoted value for each key. */
function textOf(suffix: string): Record<string, string> {
  const file = readFileSync(`_extensions/checkin/_language${suffix}.yml`, "utf8");
  return Object.fromEntries(
    [...file.matchAll(/^checkin-([\w-]+): (".*")$/gm)].map(([, key, value]) => [key!, JSON.parse(value!) as string]),
  );
}

describe("a count of people", () => {
  test.each([
    ["en", "", 0, "0 people"],
    ["en", "", 1, "1 person"],
    ["en", "", 2, "2 people"],
    ["fr", "-fr", 0, "0 personne"],
    ["fr", "-fr", 1, "1 personne"],
    ["fr", "-fr", 2, "2 personnes"],
  ])("in %s, %s, %i reads %s", (lang, suffix, count, people) => {
    const t = translator(textOf(suffix));
    for (const key of ["trainer-facts", "trainer-end-question"]) {
      const text = t(countedKey(key, count, lang), { count: String(count), date: "today" });
      expect(text).toMatch(new RegExp(`${people}(?!s)`));
    }
  });

  test("a language with more words for one keeps the plural for 21", () => {
    expect(countedKey("trainer-facts", 21, "ru")).toBe("trainer-facts");
  });
});
