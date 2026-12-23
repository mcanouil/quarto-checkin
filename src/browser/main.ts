// Entry point of checkin.js. The filter adds it only to a page that has a relay.

declare global {
  interface Window {
    quartoCheckin?: object;
  }
}

window.quartoCheckin ??= {};

export {};
