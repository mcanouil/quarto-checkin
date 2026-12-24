// The boxes of the check lists. They work whichever progress provider is used.
import { storagePrefix, storedSet, whenParsed } from "./local-set";

const BOXES = "input[data-checkin-item]";

const listeners: (() => void)[] = [];

export const boxes = () => [...document.querySelectorAll<HTMLInputElement>(BOXES)];

export function onTick(listener: () => void): void {
  listeners.push(listener);
}

export function startCheckLists(): void {
  whenParsed(() => {
    const ticks = storedSet(`${storagePrefix()}ticks`);
    const ticked = ticks.load();
    for (const box of boxes()) box.checked = ticked.has(box.dataset.checkinItem!);
    document.addEventListener("change", (event) => {
      const box = event.target;
      if (!(box instanceof HTMLInputElement) || !box.matches(BOXES)) return;
      // Items with the same text share one tick.
      for (const other of boxes()) {
        if (other.dataset.checkinItem === box.dataset.checkinItem) other.checked = box.checked;
      }
      ticks.set(box.dataset.checkinItem!, box.checked);
      for (const listener of listeners) listener();
    });
  });
}
