// Entry point of docs/assets/trainer-demo.js, which only the demonstration page of the documentation loads.
// It answers the calls to the relay of that page, so the trainer page itself is the published one.
import { readConfig } from "../browser/config";
import { DemoRelay } from "./relay";

const config = readConfig();
const relay = new DemoRelay();

// The trainer page deletes the keys of a session that its relay does not know.
// With a root of its own, it never reads the keys of a real session of this website.
document.getElementById("checkin-config")!.textContent = JSON.stringify({ ...config, root: location.pathname });

// Firefox asks the visitor before it keeps data, and there is nothing to keep here.
navigator.storage.persist = async () => false;

// Each tab has a relay of its own, so a tab must not hear that another one deleted the keys of its session.
window.BroadcastChannel = class extends EventTarget {
  postMessage(): void {}
} as unknown as typeof BroadcastChannel;

const requests = `${config.relay}/v1/`;
const network = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith(requests)) return network(input, init);
  const token = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? null;
  return relay.answer(init?.method ?? "GET", url.slice(requests.length), token, (init?.body as string | undefined) ?? null);
};

/** The parts of a socket that the relay client uses. */
class DemoSocket {
  readyState: number = WebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  #stop: (() => void) | null = null;

  constructor() {
    setTimeout(() => {
      if (this.readyState !== WebSocket.CONNECTING) return;
      this.readyState = WebSocket.OPEN;
      this.onopen?.();
    });
  }

  /** The first message holds the token, and each later one is a ping. */
  send(): void {
    if (this.#stop) this.onmessage?.({ data: "pong" });
    else this.#stop = relay.listen((message) => this.onmessage?.({ data: JSON.stringify(message) }));
  }

  close(): void {
    this.readyState = WebSocket.CLOSED;
    this.#stop?.();
  }
}

const sockets = requests.replace(/^http/, "ws");
window.WebSocket = new Proxy(WebSocket, {
  construct: (Real, [url, protocols]: [string | URL, string?]) =>
    String(url).startsWith(sockets) ? new DemoSocket() : new Real(url, protocols),
});
