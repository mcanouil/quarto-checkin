// The icons are part of the script, so that no font and no other file is loaded.
const PATHS = {
  chevron: "M9 6l6 6-6 6",
  close: "M6 6l12 12M18 6L6 18",
  help: "M8 13V5a1.5 1.5 0 013 0v6-7a1.5 1.5 0 013 0v7-5a1.5 1.5 0 013 0v9a6 6 0 01-6 6c-3 0-4-1-7-6-1-2 1-3 2-2z",
  clock: "M12 7v5l3 2M12 3a9 9 0 100 18 9 9 0 000-18",
  done: "M5 13l4 4L19 7",
  live: "M12 12h.01M8 8a6 6 0 000 8M16 8a6 6 0 010 8M5 5a10 10 0 000 14M19 5a10 10 0 010 14",
  offline: "M4 4l16 16M8 8a6 6 0 000 8M16 8a6 6 0 010 8",
  pause: "M9 6v12M15 6v12",
  join: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 18h2v2h-2z",
  warning: "M12 4l9 16H3zM12 10v4M12 17h.01",
  seen: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 100 6 3 3 0 000-6",
  session: "M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4",
};

export type IconName = keyof typeof PATHS;

const SVG = "http://www.w3.org/2000/svg";

/** A decoration: the text next to it carries the meaning. */
export function icon(name: IconName): SVGSVGElement {
  const image = document.createElementNS(SVG, "svg");
  image.setAttribute("viewBox", "0 0 24 24");
  image.setAttribute("aria-hidden", "true");
  image.setAttribute("class", "checkin-icon");
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", PATHS[name]);
  image.append(path);
  return image;
}
