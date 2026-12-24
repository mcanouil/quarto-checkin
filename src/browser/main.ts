// Entry point of checkin.js. The filter adds it only to a page that has a relay.
import { startCheckLists } from "./check-lists";
import { defaultProvider } from "./default-provider";
import { currentProvider, provide, type Progress, type ProgressProvider } from "./progress";

export interface CheckinApi {
  provide(provider: ProgressProvider): void;
  read(): Progress;
  /** Set by a provider that loads before this script. */
  provider?: ProgressProvider;
}

declare global {
  interface Window {
    quartoCheckin?: Partial<CheckinApi>;
  }
}

// A provider that loads first creates the object itself:
// window.quartoCheckin ??= { provide(provider) { this.provider = provider; } };
const early = window.quartoCheckin?.provider;
window.quartoCheckin = { provide, read: () => currentProvider().read() };
// Started first, so that a tick is stored before any provider is told of it.
startCheckLists();
provide(defaultProvider());
if (early) provide(early);
