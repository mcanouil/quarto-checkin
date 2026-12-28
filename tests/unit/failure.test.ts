import { describe, expect, test } from "vitest";
import { RelayFailure } from "../../src/browser/relay-client";
import { RELAY_TEXTS, relayText } from "../../src/browser/ui/failure";
import { translator } from "../../src/browser/ui/text";
import type { ErrorCode } from "../../src/shared/protocol";
import { LANGUAGES, textOf } from "../language";

const CODES = [
  "offline",
  "closed",
  "full",
  "rate-limited",
  "origin-refused",
  "version-mismatch",
  "not-configured",
  "server-error",
  "too-large",
] satisfies (ErrorCode | "offline")[];

describe("a relay that refuses or does not answer", () => {
  test.each(LANGUAGES)("the %s file has a text for each code", (language) => {
    const text = textOf(language);
    for (const code of CODES) expect(text, code).toHaveProperty([RELAY_TEXTS[code]!]);
    expect(text).toHaveProperty(["trainer-error-wrong-secret"]);
  });

  test("a code with a text does not show the message of the relay", () => {
    const t = translator(textOf("fr"));
    for (const code of CODES) expect(relayText(t, new RelayFailure(code, "In English."))).not.toContain("In English.");
  });

  test("any other code keeps the message of the relay", () => {
    const t = translator(textOf("en"));
    expect(relayText(t, new RelayFailure("bad-request", "In English."))).toBe("The relay did not accept this. In English.");
  });
});
