import { type BrowserContext, expect, type Page } from "@playwright/test";
import { RELAY } from "./trainer";

export async function refuseStorage(page: Page): Promise<void> {
  await page.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", {
      get() {
        throw new DOMException("refused", "SecurityError");
      },
    });
  });
}

/** Polls a value while the time of the page passes. */
export const later = <T>(page: Pick<Page, "clock">, step: number, read: () => Promise<T>) =>
  expect.poll(async () => {
    await page.clock.runFor(step);
    return read();
  });

/** Records every request to the relay, with its body and the messages of its sockets. */
export function record(context: BrowserContext, sent: Promise<string>[]) {
  context.on("request", (request) => {
    if (!request.url().startsWith(RELAY)) return;
    const read = async () => {
      const headers = Object.entries(await request.allHeaders()).flat();
      const body = request.postData() ?? "";
      const values = body === "" ? [] : Object.values(JSON.parse(body) as Record<string, unknown>);
      // Encoded text is as clear as the text itself.
      const decoded = values.map((value) => Buffer.from(String(value), "base64url").toString("latin1"));
      return [request.method(), decodeURIComponent(request.url()), ...headers, body, ...decoded].join("\n");
    };
    sent.push(read());
  });
  context.on("page", (page) =>
    page.on("websocket", (socket) => {
      sent.push(Promise.resolve(`SOCKET\n${socket.url()}`));
      socket.on("framesent", ({ payload }) => sent.push(Promise.resolve(`FRAME\n${payload.toString()}`)));
    }),
  );
}
