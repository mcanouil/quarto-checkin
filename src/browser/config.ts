// The options of the site, as checkin.lua writes them in the page.

export interface CheckinConfig {
  relay: string;
  /** The relative path from the page to the root of the site, ending in `/`. */
  root: string;
  /** Set for a document that is not part of a project: it is then the only page. */
  standalone?: boolean;
  expiresAfter: number;
  privacy: {
    controller: string;
    contact: string;
    legalBasis: string;
    interests?: string;
    dpo?: string;
    policyUrl?: string;
  };
  /** The interface text, with keys without the `checkin-` prefix. */
  text: Record<string, string>;
}

/** Call it once the page is parsed. */
export function readConfig(): CheckinConfig {
  return JSON.parse(document.getElementById("checkin-config")!.textContent!) as CheckinConfig;
}

/** The path of the root. Sites on one origin share their storage, so each name there holds it. */
export function siteRoot(): string {
  return new URL(readConfig().root, location.href).pathname;
}
