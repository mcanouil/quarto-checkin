import { expect, test } from "vitest";
import config from "../../relay/cloudflare.config";

test("the relay keeps no log, because a request holds IDs and the token of the trainer", () => {
  expect(config).toMatchObject({ worker: { observability: { enabled: false } } });
});
