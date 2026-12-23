// Entry point of checkin.js. The filter adds it only to a page that has a relay.
import { defaultProvider } from "./default-provider";
import { currentProvider, provide, type Progress, type ProgressProvider } from "./progress";

interface CheckinApi {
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
provide(defaultProvider());
if (early) provide(early);
