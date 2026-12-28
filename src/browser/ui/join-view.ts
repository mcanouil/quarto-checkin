// The full-screen view of the join link, which a trainer can project. Nothing about the people of the session goes in it.
/*!
 * The QR code comes from uqr.
 *
 * MIT License
 *
 * Copyright (c) Project Nayuki
 * Copyright (c) 2023 Anthony Fu <https://github.com/antfu>
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { encode } from "uqr";
import { copyLink } from "./parts";
import { button, h, setText, type Text } from "./text";

export interface JoinView {
  readonly isOpen: boolean;
  open(link: string, opener: HTMLElement): void;
  close(): void;
}

function qrCode(text: string, label: string): SVGSVGElement {
  const { data, size } = encode(text, { border: 4 });
  const svg = (name: string, attributes: Record<string, string>) => {
    const element = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
    return element;
  };
  const image = svg("svg", { viewBox: `0 0 ${size} ${size}`, role: "img", "aria-label": label, class: "checkin-qr" });
  const path = data.flatMap((row, y) => row.flatMap((dark, x) => (dark ? [`M${x} ${y}h1v1h-1z`] : []))).join("");
  image.append(svg("rect", { width: String(size), height: String(size), fill: "#fff" }), svg("path", { d: path, fill: "#000" }));
  return image as SVGSVGElement;
}

/** `onClose` runs after the focus is back on the opener. */
export function joinView(t: Text, onClose: () => void): JoinView {
  const title = h("h2", { id: "checkin-join-title", tabindex: "-1" }, t("join-title"));
  const address = h("p", { class: "checkin-join-link" });
  const copy = copyLink(t, t("trainer-copy-join"), {
    link: () => address.textContent!,
    select: () => getSelection()?.selectAllChildren(address),
  });
  const code = h("div");
  const element = h(
    "dialog",
    { class: "checkin-join", "aria-labelledby": title.id },
    button(t("close"), () => close(), "neutral", "close"),
    title,
    code,
    address,
    copy.element,
  );
  document.body.append(h("div", { class: "checkin-ui" }, element));

  let isOpen = false;
  let opener: HTMLElement | null = null;

  function close() {
    if (!isOpen) return;
    isOpen = false;
    element.close();
    opener?.focus();
    onClose();
  }

  element.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  // Chromium closes a dialog on a second Escape even when `cancel` is prevented.
  element.addEventListener("close", () => {
    if (!element.open) close();
  });

  return {
    get isOpen() {
      return isOpen;
    },
    open(link, from) {
      if (isOpen) return;
      isOpen = true;
      opener = from;
      copy.clear();
      if (address.textContent !== link) {
        setText(address, link);
        code.replaceChildren(qrCode(link, t("trainer-qr")));
      }
      element.showModal();
      title.focus();
    },
    close,
  };
}
