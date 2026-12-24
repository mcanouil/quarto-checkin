// The interface text, and the elements that the interface is made of.
export type Text = (key: string, values?: Record<string, string>) => string;

export function translator(text: Record<string, string>): Text {
  return (key, values = {}) =>
    (text[key] ?? key).replace(/\{([\w-]+)\}/g, (all, name: string) => values[name] ?? all);
}

/** Text is added as text nodes, so that nothing a person typed is read as HTML. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Record<string, string> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  element.append(...children);
  return element;
}

export const button = (label: string, run: () => void, className = "checkin-button") => {
  const element = h("button", { type: "button", class: className }, label);
  element.addEventListener("click", run);
  return element;
};

export function formatDate(time: number): string {
  const lang = document.documentElement.lang || "en";
  return new Intl.DateTimeFormat(lang === "en" ? "en-GB" : lang, {
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
  }).format(time);
}
