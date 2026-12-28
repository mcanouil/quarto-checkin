import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import vectors from "../unit/vectors.json" with { type: "json" };

type Crypto = typeof import("../../src/shared/crypto");

let script: string;

test.beforeAll(async () => {
  const { outputFiles } = await build({
    entryPoints: ["src/shared/crypto.ts"],
    bundle: true,
    format: "iife",
    globalName: "checkinCrypto",
    write: false,
  });
  script = outputFiles[0]!.text;
});

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.addScriptTag({ content: script });
});

test("a key from its scalar opens an envelope from another implementation", async ({ page }) => {
  const content = await page.evaluate(async ({ sessionId, trainer, participant, state }) => {
    const { importPrivate, open, sharedKey } = (window as unknown as { checkinCrypto: Crypto })
      .checkinCrypto;
    const direction = "to-trainer";
    const own = await importPrivate(trainer.scalar, trainer.publicKey);
    const key = await sharedKey(own, participant.publicKey, sessionId, direction);
    const envelope = { ...state.envelope, version: 1 as const };
    return open(key, { sessionId, direction, envelope });
  }, vectors);
  expect(content).toEqual(vectors.state.content);
});

// Node refuses this key by itself, so the unit test does not prove the check in `importPrivate`.
test("a scalar that does not match the public key is refused", async ({ page }) => {
  const result = await page.evaluate(async ({ trainer, participant }) => {
    const { importPrivate } = (window as unknown as { checkinCrypto: Crypto }).checkinCrypto;
    return importPrivate(participant.scalar, trainer.publicKey).then(
      () => "accepted",
      (error) => error.reason,
    );
  }, vectors);
  expect(result).toBe("unreadable");
});
