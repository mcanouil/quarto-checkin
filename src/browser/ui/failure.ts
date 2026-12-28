// What the panel and the trainer page say when the relay refuses or does not answer.
import type { RelayFailure } from "../relay-client";
import type { Text } from "./text";

/** The codes that have a text of their own, in the language of the page. */
export const RELAY_TEXTS: Partial<Record<RelayFailure["code"], string>> = {
  offline: "relay-offline",
  closed: "joining-closed",
  full: "relay-full",
  "rate-limited": "relay-rate-limited",
  "origin-refused": "relay-origin-refused",
  "version-mismatch": "relay-version-mismatch",
  "not-configured": "relay-not-configured",
  "server-error": "relay-server-error",
  "too-large": "too-large",
};

export function relayText(t: Text, { code, message }: RelayFailure): string {
  const key = RELAY_TEXTS[code];
  return key ? t(key) : t("relay-failed", { reason: message });
}
