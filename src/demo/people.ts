// The invented participants of the demonstration, and what they do while a visitor watches.
import type { ParticipantState, Place } from "../shared/protocol";

const MODULES = ["Set up", "Import data", "Draw a plot", "Share the result"];
const BOXES = 5;

/** What a participant shows. The simulation adds the times and seals it. */
export type Content = Omit<ParticipantState, "sentAt" | "name">;

const place = (module: number, heading: string | null = null): Place => ({
  title: MODULES[module]!,
  path: `/part-${module + 1}.html`,
  heading,
});

/** Somebody who works on one module, and has opened all of those before it. */
const working = (module: number, ticked: number): Content => ({
  paused: false,
  place: place(module),
  progress: {
    modules: MODULES.map((title, index) => ({ title, opened: index <= module ? 1 : 0, total: 1 })),
    boxes: { ticked, total: BOXES },
  },
  help: null,
  messages: [],
});

const minutes = (count: number) => count * 60_000;

/** `now` is the time of the start of the session. */
export function firstPeople(now: number): { name: string; ago: number; content: Content }[] {
  const at = place(1, "Read a file");
  return [
    { name: "Amina", ago: minutes(1), content: working(2, 3) },
    {
      name: "Bruno",
      ago: minutes(4),
      content: {
        ...working(1, 2),
        help: { id: "help-bruno", openedAt: now - minutes(4), place: at },
        messages: [
          { id: "message-bruno", text: "R says that it cannot open the file.", sentAt: now - minutes(4), place: at },
        ],
      },
    },
    { name: "Chloé", ago: minutes(2), content: working(1, 4) },
    { name: "Diego", ago: minutes(6), content: { ...working(1, 1), paused: true, place: null, progress: null } },
    { name: "Emi", ago: minutes(20), content: working(0, 2) },
  ];
}

/** What happens next. `after` counts from the start of the session. */
export const STEPS: { after: number; name: string; next(last: Content, now: number): Content }[] = [
  { after: 6_000, name: "Amina", next: (last) => ({ ...last, progress: working(2, 4).progress }) },
  {
    after: 12_000,
    name: "Chloé",
    next: (last, now) => ({ ...last, help: { id: "help-chloe", openedAt: now, place: place(1, "Clean the names") } }),
  },
  {
    after: 20_000,
    name: "Chloé",
    next: (last, now) => ({
      ...last,
      messages: [
        { id: "message-chloe", text: "Two columns have the same name.", sentAt: now, place: place(1, "Clean the names") },
      ],
    }),
  },
  { after: 28_000, name: "Emi", next: () => working(1, 0) },
  { after: 36_000, name: "Farid", next: () => working(0, 0) },
  { after: 45_000, name: "Amina", next: () => working(3, 0) },
  { after: 55_000, name: "Farid", next: () => working(0, 2) },
  { after: 65_000, name: "Emi", next: () => working(1, 2) },
  { after: 80_000, name: "Farid", next: () => working(1, 0) },
  { after: 95_000, name: "Amina", next: () => working(3, 3) },
];
