// The interface text, and the elements that the interface is made of.
import type { Place } from "../../shared/protocol";
import { icon, type IconName } from "./icons";

export type Text = (key: string, values?: Record<string, string>) => string;

export function translator(text: Record<string, string>): Text {
  return (key, values = {}) =>
    (text[key] ?? key).replace(/\{([\w-]+)\}/g, (all, name: string) => values[name] ?? all);
}

const pageLanguage = () => document.documentElement.lang || "en";

/** The key of a text that says a number. Only a count of 0 or 1 can take the singular, as the language decides. */
export function countedKey(key: string, count: number, lang = pageLanguage()): string {
  return count < 2 && new Intl.PluralRules(lang).select(count) === "one" ? `${key}-one` : key;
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

/** Main: the one main action of a group. Quiet: an action that few people need. */
export type Level = "main" | "neutral" | "quiet";

const LEVELS: Record<Level, string> = {
  main: "checkin-button checkin-main",
  neutral: "checkin-button",
  quiet: "checkin-button checkin-quiet",
};

export function button(label: string, run: () => void, level: Level = "neutral", iconName?: IconName): HTMLButtonElement {
  const element = h("button", { type: "button", class: LEVELS[level] });
  setLabel(element, label, iconName);
  element.addEventListener("click", run);
  return element;
}

export function submitButton(label: string, level: Level = "neutral"): HTMLButtonElement {
  return h("button", { type: "submit", class: LEVELS[level] }, label);
}

/** Writes nothing when nothing changes, so that live text is not read again. */
export function setText(element: Element, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

/** Without an icon name, the element has no icon. Nothing is written when nothing changes. */
export function setLabel(element: HTMLElement, label: string, iconName?: IconName): void {
  if (element.textContent === label && element.dataset.icon === iconName) return;
  if (iconName) element.dataset.icon = iconName;
  else delete element.dataset.icon;
  element.replaceChildren(...(iconName ? [icon(iconName), h("span", {}, label)] : [label]));
}

/** A page, and the part of it that the person is in. */
export const placeText = ({ heading, title }: Place) => (heading === null ? title : `${heading} · ${title}`);

export function formatDate(time: number): string {
  const lang = pageLanguage();
  return new Intl.DateTimeFormat(lang === "en" ? "en-GB" : lang, {
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
  }).format(time);
}
