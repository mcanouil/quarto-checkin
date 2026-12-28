import { describe, expect, test } from "vitest";
import { countedKey, translator } from "../../src/browser/ui/text";
import { textOf } from "./language";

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
