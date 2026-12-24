// The full notice that article 13 of the GDPR asks for.
import type { CheckinConfig } from "../config";
import { formatDate, h, translator } from "./text";

const ADDENDUM = "https://www.cloudflare.com/cloudflare-customer-dpa/";

export function noticeContent(
  config: CheckinConfig,
  facts: { region: string | null; expiresAt: number },
): DocumentFragment {
  const t = translator(config.text);
  const { controller, contact, dpo, legalBasis, interests, policyUrl } = config.privacy;
  const content = document.createDocumentFragment();
  const section = (title: string, ...parts: (Node | string)[]) =>
    content.append(h("h3", {}, t(title)), ...parts.map((part) => (typeof part === "string" ? h("p", {}, part) : part)));
  const link = (address: string, label: string) => h("a", { href: address, rel: "noreferrer" }, label);

  section("notice-controller", controller);
  section("notice-contact", contact);
  if (dpo) section("notice-dpo", dpo);
  section("notice-purpose", t("notice-purpose-text"));
  section("notice-basis", t(`basis-${legalBasis}`));
  if (legalBasis === "legitimate-interests" && interests) section("notice-interests", interests);
  section("notice-sent", t("notice-sent-text"));
  section(
    "notice-carrier",
    t("notice-carrier-text"),
    t(facts.region === "eu" ? "notice-region-eu" : "notice-region-any"),
    t("notice-transfer"),
    h("p", {}, link(ADDENDUM, t("notice-addendum"))),
  );
  section("notice-retention", t("notice-expiry", { date: formatDate(facts.expiresAt) }), t("notice-restore"));
  section("notice-rights", t("notice-rights-text"), t("notice-complaint"));
  section("notice-choice", t("notice-choice-text"), t("notice-automated"));
  if (policyUrl) section("notice-policy", h("p", {}, link(policyUrl, policyUrl)));
  return content;
}
