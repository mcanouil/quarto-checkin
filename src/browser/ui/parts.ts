// The parts that the panel and the page of the trainer share.
import { icon, type IconName } from "./icons";
import { h } from "./text";

/** A part of the panel that opens and closes. It is closed at first. */
export function area(title: string, ...children: Node[]): HTMLDetailsElement {
  return h(
    "details",
    { class: "checkin-area" },
    h("summary", {}, icon("chevron"), title),
    h("div", { class: "checkin-area-content" }, ...children),
  );
}

export function note(iconName: IconName, ...children: (Node | string)[]): HTMLDivElement {
  return h("div", { class: "checkin-note" }, icon(iconName), h("div", { class: "checkin-note-content" }, ...children));
}

/**
 * Gives our buttons the corners of the buttons of the site.
 * They are measured, because some themes set them without `--bs-border-radius`.
 */
export function takeCorners(): void {
  const page = document.documentElement;
  if (page.style.getPropertyValue("--checkin-corner") !== "") return;
  const sample = h("span", { class: "btn", style: "display: none" });
  document.body.append(sample);
  const style = getComputedStyle(sample);
  // Only Bootstrap sets this variable. Without it, the corners of the style sheet stay.
  if (style.getPropertyValue("--bs-btn-padding-x") !== "") {
    page.style.setProperty("--checkin-corner", style.borderTopLeftRadius.split(" ")[0]!);
  }
  sample.remove();
}
