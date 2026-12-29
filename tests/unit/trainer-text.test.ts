// The filter leaves the `trainer-` text out of a page without the page of the trainer.
// The panel must read none of the text that is left out.
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { beforeAll, describe, expect, test } from "vitest";
import { textOf } from "../language";

const KEYS = Object.keys(textOf("en"));

const table = /^local PANEL_TRAINER_TEXT = \{$(.*?)^\}$/ms.exec(readFileSync("_extensions/checkin/checkin.lua", "utf8"))![1]!;
const PANEL_TRAINER_TEXT = [...table.matchAll(/\["(.+?)"\] = true/g)].map((match) => match[1]!);

/** The keys that the panel script can read: by name, by the start of a name, or as the singular of a name. */
let read: string[];
let starts: string[];

beforeAll(async () => {
  const { outputFiles } = await build({
    entryPoints: ["src/browser/main.ts"],
    bundle: true,
    format: "iife",
    target: "es2022",
    write: false,
  });
  const code = outputFiles[0]!.text;
  const names = new Set([...code.matchAll(/"([a-z][a-z0-9-]*)"/g)].map((match) => match[1]!));
  // Such as `help-${help}`.
  starts = [...new Set([...code.matchAll(/`([a-z][a-z0-9-]*-)\$\{/g)].map((match) => match[1]!))];
  const counted = new Set([...code.matchAll(/countedKey\d*\(\s*"([a-z0-9-]+)"/g)].map((match) => `${match[1]!}-one`));
  read = KEYS.filter((key) => names.has(key) || counted.has(key) || starts.some((start) => key.startsWith(start)));
});

describe("the text of a page without the page of the trainer", () => {
  test("holds each `trainer-` key that the panel reads, and no other", () => {
    expect(read.filter((key) => key.startsWith("trainer-")).sort()).toEqual([...PANEL_TRAINER_TEXT].sort());
  });

  // A key of the trainer page alone must start with `trainer-`, or every page gets it.
  test("holds no other key that the panel does not read", () => {
    expect(KEYS.filter((key) => !key.startsWith("trainer-") && !read.includes(key))).toEqual([]);
  });

  test("names each key that the panel builds as it runs", () => {
    expect(starts.filter((start) => KEYS.some((key) => key.startsWith(start))).sort()).toEqual([
      "basis-",
      "help-",
      "short-",
      "state-",
    ]);
  });
});
