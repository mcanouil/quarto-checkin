import { expect, test } from "vitest";
import { isSafeAddress } from "../../relay/client";

test.each(["https://relay.example", "http://localhost:8787"])("%s can get the owner secret", (address) => {
  expect(isSafeAddress(address)).toBe(true);
});

test.each(["http://relay.example", "http://localhost.example", "http://127.0.0.1:8787", "ftp://localhost", "relay.example"])(
  "%s cannot get the owner secret",
  (address) => {
    expect(isSafeAddress(address)).toBe(false);
  },
);
