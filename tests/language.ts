import { readFileSync } from "node:fs";

export const LANGUAGES = ["en", "fr", "de", "es"] as const;

/** The language files hold one quoted value for each key. */
export function textOf(language: (typeof LANGUAGES)[number]): Record<string, string> {
  const suffix = language === "en" ? "" : `-${language}`;
  const file = readFileSync(`_extensions/checkin/_language${suffix}.yml`, "utf8");
  return Object.fromEntries(
    [...file.matchAll(/^checkin-([\w-]+): (".*")$/gm)].map(([, key, value]) => [key!, JSON.parse(value!) as string]),
  );
}
