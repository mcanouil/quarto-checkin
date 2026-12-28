import { readFileSync } from "node:fs";

export const LANGUAGES = ["", "-fr", "-de", "-es"];

/** The language files hold one quoted value for each key. */
export function textOf(suffix: string): Record<string, string> {
  const file = readFileSync(`_extensions/checkin/_language${suffix}.yml`, "utf8");
  return Object.fromEntries(
    [...file.matchAll(/^checkin-([\w-]+): (".*")$/gm)].map(([, key, value]) => [key!, JSON.parse(value!) as string]),
  );
}
