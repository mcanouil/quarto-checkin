import { type BrowserContext, expect, type Page } from "@playwright/test";
import { RELAY } from "./trainer";

export async function refuseStorage(page: Page, storage: "indexedDB" | "sessionStorage" = "indexedDB"): Promise<void> {
  await page.addInitScript((name) => {
    Object.defineProperty(window, name, {
      get() {
        throw new DOMException("refused", "SecurityError");
      },
    });
  }, storage);
}

/** The parts of a well-formed link to a session that no relay knows. */
export const sample = (() => {
  const id = "AbCdEfGhIjKlMnOpQr-_12";
  const scalar = "0123456789abcdefghijABCDEFGHIJ0123456789-_x";
  return { id, scalar, join: `#checkin=${id}`, trainer: `#checkin-trainer=${id}.${scalar}` };
})();

/** Polls a value while the time of the page passes. */
export const later = <T>(page: Pick<Page, "clock">, step: number, read: () => Promise<T>) =>
  expect.poll(async () => {
    await page.clock.runFor(step);
    return read();
  });

/** The pixels of a screenshot, with four values for each. The page decodes it. */
export async function pixelsOf(page: Page, screenshot: Buffer) {
  return page.evaluate(async (picture) => {
    const image = new Image();
    image.src = `data:image/png;base64,${picture}`;
    await image.decode();
    const { width, height } = image;
    const context = Object.assign(document.createElement("canvas"), { width, height }).getContext("2d")!;
    context.drawImage(image, 0, 0);
    return { data: Array.from(context.getImageData(0, 0, width, height).data), width, height };
  }, screenshot.toString("base64"));
}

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
