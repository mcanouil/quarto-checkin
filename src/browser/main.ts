// Entry point of checkin.js. The filter adds it only to a page that has a relay.
import type { Progress } from "../shared/protocol";
import { startCheckLists } from "./check-lists";
import { systemClock } from "./clock";
import { readConfig, siteRoot } from "./config";
import { defaultProvider } from "./default-provider";
import { type Link, openedLink, reloadOnLink } from "./link";
import { joinLinkOpened, whenParsed } from "./local-set";
import { browserPage } from "./page";
import { type Participant, startParticipant } from "./participant";
import { currentProvider, provide, type ProgressProvider } from "./progress";
import { relayClient } from "./relay-client";
import { openStore } from "./store";
import { mountPanel } from "./ui/panel";

export interface CheckinApi {
  provide(provider: ProgressProvider): void;
  read(): Progress;
  /** Set by a provider that loads before this script. */
  provider?: ProgressProvider;
  /** The link that opened the page. */
  link: Link;
  /** Null before the first join link, or when the browser refuses to store. Rejects when the relay does not have the key of the link. */
  participant: Promise<Participant | null>;
}

declare global {
  interface Window {
    quartoCheckin?: Partial<CheckinApi>;
  }
}

// A provider that loads first creates the object itself:
// window.quartoCheckin ??= { provide(provider) { this.provider = provider; } };
const early = window.quartoCheckin?.provider;
const link = openedLink();
reloadOnLink();
// Started first, so that a tick is stored before any provider is told of it.
startCheckLists();
provide(defaultProvider(link));
if (early) provide(early);

// Last, so that the boxes and the provider are ready.
const parsed = new Promise<void>((resolve) => whenParsed(resolve));

async function start(): Promise<Participant | null> {
  await parsed;
  if (!joinLinkOpened(link)) return null;
  const store = await openStore(siteRoot());
  if (store === null) return null;
  return startParticipant({ link, store, relay: relayClient(readConfig().relay), page: browserPage, clock: systemClock });
}

const participant = start();
const invited = link?.kind === "join";

/** Without a participant, there is a button only for the person who opened a join link. */
function mount(participant: Participant | null, error?: string): void {
  // The page of the trainer shows no panel, unless it is a single document: the join link then opens it.
  if (document.querySelector(".checkin-trainer") && !readConfig().standalone) return;
  if (participant === null && !invited) return;
  const storageRefused = participant === null && error === undefined;
  mountPanel({ participant, config: readConfig(), storageRefused, error, open: invited });
}

participant.then(mount, (error: unknown) => {
  console.error(error);
  mount(null, error instanceof Error ? error.message : String(error));
});
window.quartoCheckin = { provide, read: () => currentProvider().read(), link, participant };
