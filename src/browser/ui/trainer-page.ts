// Entry point of checkin-trainer.js, which the filter adds only to a page with a `.checkin-trainer` div.
import { systemClock } from "../clock";
import { type CheckinConfig, readConfig, siteRoot } from "../config";
import { type Link, onThisSite } from "../link";
import { whenParsed } from "../local-set";
import { RelayFailure, relayClient } from "../relay-client";
import { openStore } from "../store";
import { type Person, startTrainer, type Trainer, type TrainerErrorKey, type TrainerView } from "../trainer";
import type { Place } from "../../shared/protocol";
import { relayText } from "./failure";
import { icon } from "./icons";
import { joinView } from "./join-view";
import { copyLink, note, takeCorners } from "./parts";
import { followBars, sidePanel } from "./side-panel";
import { button, countedKey, formatDate, h, type Level, placeText, setLabel, setText, submitButton, type Text, translator } from "./text";

/** How often the waiting times are written again. */
const TICK = 15_000;
/** A message that was sent this shortly before a request belongs to it. */
const WITH_REQUEST = 1000;

type Sort = "least-advanced" | "name" | "last-change";

/** Puts the children in this order. The one with the focus is not moved, because a move takes the focus away. */
function arrange(parent: Element, wanted: Element[]): void {
  const keep = new Set(wanted);
  for (const child of [...parent.children]) if (!keep.has(child)) child.remove();
  const still = Math.max(0, wanted.findIndex((element) => element.contains(document.activeElement)));
  const first = wanted[still];
  if (!first) return;
  if (first.parentElement !== parent) parent.append(first);
  for (let index = still - 1; index >= 0; index--) {
    const before = wanted[index + 1]!;
    if (before.previousElementSibling !== wanted[index]) parent.insertBefore(wanted[index]!, before);
  }
  for (let index = still + 1; index < wanted.length; index++) {
    const after = wanted[index - 1]!.nextElementSibling;
    if (after !== wanted[index]) parent.insertBefore(wanted[index]!, after);
  }
}

/** One element for each key, which stays while its key does. */
function keyed<T, P extends { element: HTMLElement }>(
  parent: Element,
  create: (key: string) => P,
  update: (part: P, item: T) => void,
): (items: T[], keyOf: (item: T) => string) => void {
  const parts = new Map<string, P>();
  return (items, keyOf) => {
    const next = items.map((item) => {
      const key = keyOf(item);
      const part = parts.get(key) ?? create(key);
      parts.set(key, part);
      update(part, item);
      return [key, part] as const;
    });
    const present = new Set(next.map(([key]) => key));
    for (const key of parts.keys()) if (!present.has(key)) parts.delete(key);
    arrange(
      parent,
      next.map(([, part]) => part.element),
    );
  };
}

/** The nearest part of the page that scrolls, which in a dashboard is a card. */
function scrollerOf(element: Element): Element {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent);
    if ((overflowY === "auto" || overflowY === "scroll") && parent.scrollHeight > parent.clientHeight) return parent;
  }
  return document.scrollingElement!;
}

/** Changes the page, and keeps what the trainer looks at in its place. */
function steadily(root: HTMLElement, change: () => void): void {
  const focused = document.activeElement;
  const anchor =
    focused && root.contains(focused)
      ? focused
      : [...root.querySelectorAll("tbody tr")].find((row) => row.getBoundingClientRect().top >= 0);
  const scroller = scrollerOf(root);
  const top = anchor?.getBoundingClientRect().top;
  const scrolled = scroller.scrollTop;
  change();
  if (anchor?.isConnected && top !== undefined && scrolled > 0) {
    scroller.scrollTop += anchor.getBoundingClientRect().top - top;
  }
}

function advance({ state }: Person): [number, number] {
  const { modules = [], boxes } = state.progress ?? {};
  const opened = modules.reduce((sum, module) => sum + module.opened, 0);
  const total = modules.reduce((sum, module) => sum + module.total, 0);
  return [total === 0 ? 0 : opened / total, !boxes || boxes.total === 0 ? 0 : boxes.ticked / boxes.total];
}

const byName = (a: Person, b: Person) => a.name.localeCompare(b.name, undefined, { numeric: true }) || a.id.localeCompare(b.id);

const ORDERS: Record<Sort, (a: Person, b: Person) => number> = {
  "least-advanced": (a, b) => {
    const [first, second] = [advance(a), advance(b)];
    return first[0] - second[0] || first[1] - second[1] || byName(a, b);
  },
  name: byName,
  "last-change": (a, b) => b.lastChange - a.lastChange || byName(a, b),
};

const nameOf = ({ name, tag }: Person) => (tag === null ? name : `${name} · ${tag}`);

function reason(t: Text, error: unknown): string {
  const { key } = error as { key?: TrainerErrorKey };
  if (key) return t(`trainer-error-${key}`);
  if (error instanceof RelayFailure) return relayText(t, error);
  return t("failed");
}

function mountTrainer(root: HTMLElement, trainer: Trainer, t: Text): void {
  let view = trainer.view;
  let sort: Sort = "least-advanced";
  /** Kept only in this page: the trainer link cannot be made again. */
  let trainerLink: string | null = null;

  const title = document.title;
  const known = new Set(view.people.flatMap((person) => (person.helpStatus === "none" ? [] : [person.state.help!.id])));
  let toldNotLive = false;
  let everLive = view.status === "live";

  const errorText = () => h("p", { class: "checkin-error", role: "alert" });

  /** Runs one action, and shows in `error` why it failed. */
  async function attempt(error: HTMLElement, action: () => Promise<unknown>): Promise<void> {
    const show = (text: string) => steadily(root, () => setText(error, text));
    show("");
    try {
      await action();
    } catch (caught) {
      console.error(caught);
      show(reason(t, caught));
    }
  }

  /** For the actions in the lists. It stays in view while the page scrolls. */
  const listError = errorText();
  listError.classList.add("checkin-sticky");

  /** A button that asks once before it acts. `reset` takes the question back and leaves the focus where it is. */
  function confirmed(
    label: string,
    yes: string,
    no: string,
    act: () => void,
    options: { level?: Level; describedBy?: string; labelledBy?: string; onAsk?: () => void } = {},
  ) {
    const { level, describedBy, labelledBy, onAsk } = options;
    const ask = button(label, () => answer(true), level);
    const cancel = button(no, () => answer(false), "main");
    const confirm = button(yes, () => {
      answer(false);
      act();
    });
    for (const element of [ask, confirm]) if (describedBy) element.setAttribute("aria-describedby", describedBy);
    const group = h("span", { class: "checkin-actions" }, cancel, confirm);
    if (labelledBy) {
      group.setAttribute("role", "group");
      group.setAttribute("aria-labelledby", labelledBy);
    }
    const show = (on: boolean) => {
      ask.hidden = on;
      group.hidden = !on;
      onAsk?.();
    };
    const answer = (on: boolean) => {
      show(on);
      (on ? cancel : ask).focus();
    };
    ask.hidden = false;
    group.hidden = true;
    return {
      element: h("span", {}, ask, group),
      get asking() {
        return !group.hidden;
      },
      reset: () => show(false),
      /** For a label that holds a number. */
      set label(text: string) {
        setText(ask, text);
      },
    };
  }

  const forget = (error: HTMLElement) =>
    button(t("trainer-forget"), () => void attempt(error, () => trainer.forgetSecret()));

  // Without a session.

  const secret = h("input", { type: "password", autocomplete: "off", "aria-describedby": "checkin-secret-error" });
  const secretError = h("p", { class: "checkin-error", role: "alert", id: "checkin-secret-error" });
  secret.addEventListener("input", () => {
    secretError.textContent = "";
    secret.removeAttribute("aria-invalid");
  });
  const keepText = h("p", { id: "checkin-keep-secret" }, t("trainer-keep-secret-text"));
  const keep = h("input", { type: "checkbox", "aria-describedby": keepText.id });
  const secretField = h(
    "div",
    {},
    h("label", { class: "checkin-field" }, t("trainer-secret"), secret),
    secretError,
    h("label", { class: "checkin-check" }, keep, t("trainer-keep-secret")),
    keepText,
  );
  const overText = h("p", { class: "checkin-state" }, t("trainer-over"));
  const startButton = submitButton(t("trainer-start"), "main");
  const startForm = h("form", { novalidate: "" }, secretField, startButton);
  const startError = errorText();
  const forgetAtStart = forget(startError);
  const start = h("div", {}, overText, startForm, startError, forgetAtStart);
  startForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const typed = view.secretKept ? undefined : secret.value.trim();
    if (typed === "") {
      secretError.textContent = t("trainer-secret-empty");
      secret.setAttribute("aria-invalid", "true");
      secret.focus();
      return;
    }
    void attempt(startError, async () => {
      const links = await trainer.start(typed, keep.checked);
      secret.value = "";
      keep.checked = false;
      trainerLink = links.trainerLink;
      render();
    });
  });

  // The trainer link.

  const ownLink = h("input", { type: "text", readonly: "" });
  const copyOwn = copyLink(t, t("trainer-copy-own"), { link: () => ownLink.value, select: () => ownLink.select() });
  const ownField = h("div", {}, h("label", { class: "checkin-field" }, t("trainer-own-link"), ownLink), copyOwn.element);
  const ownWarning = h("p", { class: "checkin-state" }, t("trainer-own-warning"));
  const ownNote = note(
    "warning",
    ownWarning,
    confirmed(t("trainer-hide"), t("trainer-hide-yes"), t("trainer-hide-no"), () => {
      trainerLink = null;
      render();
    }).element,
  );

  // The bar and its notes.

  const status = h("strong", { class: "checkin-with-icon" });
  const facts = h("span");
  const showJoin = button(t("trainer-join-link"), () => joinDialog.open(trainer.joinLink()), "main", "join");
  showJoin.setAttribute("aria-haspopup", "dialog");
  const joinDialog = joinView(t, showJoin, () => announce());
  const showSession = button(
    t("trainer-session"),
    () => (sessionPanel.isOpen ? sessionPanel.close() : sessionPanel.open()),
    "neutral",
    "session",
  );
  const bar = h(
    "div",
    { class: "checkin-bar" },
    h("div", {}, status, facts),
    h("div", { class: "checkin-actions" }, showJoin, showSession),
  );
  const offline = note("offline", t("trainer-offline"));
  offline.classList.add("checkin-error");
  const unreadableText = h("span", { id: "checkin-unreadable" });
  const removeUnlisted = confirmed(
    "",
    t("trainer-remove-yes"),
    t("cancel"),
    () =>
      void attempt(listError, async () => {
        const { removed, failure } = await trainer.removeUnlisted();
        if (removed > 0) sessionPanel.announce(t("trainer-removed", { count: String(removed) }));
        if (failure) throw failure;
      }),
    { describedBy: unreadableText.id },
  );
  const unreadable = note("warning", unreadableText, h("div", {}, removeUnlisted.element));

  // The session panel.

  const sessionPanel = sidePanel({
    id: "checkin-session",
    title: t("trainer-session"),
    closeLabel: t("close"),
    opener: showSession,
    onClose() {
      end.reset();
      for (const error of [joiningError, secretKeptError, endError]) error.textContent = "";
    },
  });

  const joiningTitle = h("h3");
  const joiningError = errorText();
  const joining = button("", () => void attempt(joiningError, () => trainer.setJoining(!view.joining)));

  const secretKeptError = errorText();
  const forgetInSession = h(
    "section",
    {},
    h("h3", {}, t("trainer-secret")),
    h("p", {}, t("trainer-secret-text")),
    forget(secretKeptError),
    secretKeptError,
  );

  const endTitle = h("h3", { id: "checkin-session-end" });
  const endError = errorText();
  const end = confirmed(
    t("trainer-end"),
    t("trainer-end-yes"),
    t("cancel"),
    () => void attempt(endError, () => trainer.end()),
    { onAsk: () => showEndTitle(), labelledBy: endTitle.id },
  );
  function showEndTitle() {
    const count = view.people.length;
    setText(
      endTitle,
      end.asking ? t(countedKey("trainer-end-question", count), { count: String(count) }) : t("trainer-end"),
    );
  }
  showEndTitle();

  sessionPanel.body.append(
    h(
      "div",
      { class: "checkin-groups" },
      h("section", {}, joiningTitle, h("p", {}, t("trainer-joining-text")), joining, joiningError),
      forgetInSession,
      h("section", {}, endTitle, h("p", {}, t("trainer-end-text")), end.element, endError),
    ),
  );

  // The requests.

  const pill = () => h("span", { class: "checkin-pill" });
  const helpCount = pill();
  const helpHeading = h("h2", { id: "checkin-trainer-help", tabindex: "-1" }, t("trainer-help"), " ", helpCount);
  const helpList = h("ul", { class: "checkin-requests", role: "list", "aria-labelledby": helpHeading.id });
  const showRequests = keyed(
    helpList,
    (id) => {
      const name = h("strong", { id: `checkin-request-${id}` });
      const place = h("span");
      const waiting = h("span", { class: "checkin-with-icon" });
      const text = h("span", { class: "checkin-message" });
      const act = (label: string, run: () => Promise<void>, level?: Level) => {
        const element = button(label, () => void attempt(listError, run), level);
        element.setAttribute("aria-describedby", name.id);
        return element;
      };
      const seen = act(t("trainer-seen"), () => trainer.markSeen(id));
      seen.classList.add("checkin-seen");
      const done = act(t("trainer-done"), () => trainer.markDone(id), "main");
      const element = h("li", {}, name, place, waiting, text, h("span", { class: "checkin-actions" }, seen, done));
      return { element, name, place, waiting, text, seen };
    },
    (part, person: Person) => {
      const { help, messages } = person.state;
      const fresh = new Set(person.newMessages);
      const message = messages.filter((m) => fresh.has(m.id) || m.sentAt >= help!.openedAt - WITH_REQUEST).at(-1);
      setText(part.name, nameOf(person));
      setText(part.place, placeText(help!.place));
      setLabel(part.waiting, ago(person.helpSince!), "clock");
      setText(part.text, message ? `“${message.text}”` : t("trainer-no-message"));
      const seen = person.helpStatus === "seen";
      part.seen.setAttribute("aria-disabled", String(seen));
      setLabel(part.seen, t("trainer-seen"), seen ? "seen" : undefined);
    },
  );

  // Everyone.

  const everyone = h("h2", { tabindex: "-1" }, t("trainer-everyone"));
  const order = h(
    "select",
    {},
    ...(["least-advanced", "name", "last-change"] as const).map((value) =>
      h("option", { value }, t(`trainer-sort-${value}`)),
    ),
  );
  order.addEventListener("change", () => {
    sort = order.value as Sort;
    render();
  });
  const nobody = note("join", t("trainer-nobody"));
  const columns = ["name", "place", "modules", "boxes", "change", "actions"] as const;
  const body = h("tbody", { role: "rowgroup" });
  const table = h(
    "table",
    { class: "checkin-people", role: "table" },
    h(
      "thead",
      { role: "rowgroup" },
      h("tr", { role: "row" }, ...columns.map((c) => h("th", { role: "columnheader", scope: "col" }, t(`trainer-column-${c}`)))),
    ),
    body,
  );

  function count(label: string) {
    const fill = h("span");
    const meter = h("span", { class: "checkin-meter", "aria-hidden": "true" }, fill);
    const text = h("span");
    const element = h("td", { role: "cell", class: "checkin-count", "data-label": label }, meter, text);
    return {
      element,
      show(done: number | undefined, total: number) {
        meter.hidden = done === undefined || total === 0;
        fill.style.inlineSize = `${(100 * (done ?? 0)) / (total || 1)}%`;
        setText(text, done === undefined ? t("trainer-not-shared") : t("trainer-of", { done: String(done), total: String(total) }));
      },
    };
  }

  /** Adds or removes `tag`, and writes nothing when it is already so. */
  function mark(parent: Element, tag: Element, on: boolean): void {
    if (on === (tag.parentElement === parent)) return;
    if (on) parent.append(tag);
    else tag.remove();
  }

  const showRows = keyed(
    body,
    (id) => {
      const name = h("th", { role: "rowheader", scope: "row", id: `checkin-person-${id}` });
      const place = h("td", { role: "cell", "data-label": t("trainer-column-place") });
      const modules = count(t("trainer-column-modules"));
      const boxes = count(t("trainer-column-boxes"));
      const time = h("span", { class: "checkin-time" });
      const change = h("td", { role: "cell", "data-label": t("trainer-column-change") }, time);
      const paused = h("span", { class: "checkin-tag" }, icon("pause"), t("trainer-paused"));
      const quiet = h("span", { class: "checkin-tag" }, icon("clock"), t("trainer-quiet"));
      const remove = confirmed(
        t("trainer-remove"),
        t("trainer-remove-yes"),
        t("cancel"),
        () => void attempt(listError, () => trainer.remove(id)),
        { level: "quiet", describedBy: name.id },
      );
      const element = h("tr", { role: "row" }, name, place, modules.element, boxes.element, change, h("td", { role: "cell" }, remove.element));
      return { element, name, place, modules, boxes, change, time, paused, quiet };
    },
    (part, person: Person) => {
      const { place, progress, paused } = person.state;
      setText(part.name, nameOf(person));
      setText(part.place, place ? placeText(place) : t("trainer-not-shared"));
      part.modules.show(
        progress?.modules.filter((m) => m.total > 0 && m.opened >= m.total).length,
        progress?.modules.length ?? 0,
      );
      part.boxes.show(progress?.boxes.ticked, progress?.boxes.total ?? 0);
      setText(part.time, ago(person.lastChange));
      mark(part.change, part.paused, paused);
      mark(part.change, part.quiet, person.quiet);
    },
  );

  // The messages.

  const newCount = pill();
  const messagesHeading = h("h2", { tabindex: "-1" }, t("trainer-messages"), " ", newCount);
  const markAll = button(t("trainer-mark-all"), () => void attempt(listError, () => trainer.markMessagesSeen()));
  const messageList = h("ul", { class: "checkin-messages" });
  interface Sent {
    key: string;
    from: string;
    place: Place;
    time: number;
    text: string;
    fresh: boolean;
  }
  const showMessages = keyed(
    messageList,
    () => {
      const about = h("span");
      const text = h("span", { class: "checkin-message" });
      const tag = h("span", { class: "checkin-tag" }, t("trainer-new"));
      return { element: h("li", {}, about, text), about, tag, text };
    },
    (part, sent: Sent) => {
      setText(part.about, [sent.from, placeText(sent.place), ago(sent.time)].join(" · "));
      if (!sent.fresh) part.tag.remove();
      else if (!part.tag.isConnected) part.about.after(part.tag);
      setText(part.text, sent.text);
    },
  );

  const lists = h(
    "div",
    {},
    helpHeading,
    helpList,
    h("div", { class: "checkin-row" }, everyone, h("label", {}, t("trainer-sort"), order)),
    table,
    h("div", { class: "checkin-row" }, messagesHeading, markAll),
    messageList,
  );
  const session = h("div", {}, bar, ownNote, offline, unreadable, listError, nobody, lists);

  takeCorners();
  followBars();
  root.tabIndex = -1;
  root.replaceChildren(start, session);

  // Showing the view.

  function ago(time: number): string {
    // Rounded, because the time of the relay is known only to within the delay of a request.
    const minutes = Math.round((trainer.now() - time) / 60_000);
    return minutes < 1 ? t("trainer-just-now") : t("trainer-minutes", { count: String(minutes) });
  }

  function statusText({ status }: TrainerView): string {
    return status === "live" ? t("trainer-live") : status === "offline" ? t("trainer-offline") : t("trainer-polling");
  }

  function announce(): void {
    // The join view can be on the wall. What happens in the meantime is told when it closes.
    if (joinDialog.isOpen) {
      everLive ||= view.status === "live";
      return;
    }
    const news = view.people.filter((p) => p.helpStatus === "waiting" && !known.has(p.state.help!.id));
    for (const person of news) known.add(person.state.help!.id);
    if (news.length > 0) {
      sessionPanel.announce(news.map((p) => t("trainer-needs-help", { name: nameOf(p) })).join(" "));
    } else {
      // The page is not live for a moment after it opens, which is not worth telling.
      const notLive = view.status === "offline" || view.status === "polling";
      if (notLive ? !toldNotLive && everLive : view.status === "live" && toldNotLive) {
        toldNotLive = notLive;
        sessionPanel.announce(statusText(view));
      }
    }
    everLive ||= view.status === "live";
  }

  function render(): void {
    const { people } = view;
    const active = view.status !== "none" && view.status !== "over";
    if (!active) {
      joinDialog.close();
      sessionPanel.close();
    }
    const focused = document.activeElement;
    const inPage = root.contains(focused);
    const inPanel = sessionPanel.element.contains(focused);

    start.hidden = active;
    session.hidden = !active;
    overText.hidden = view.status !== "over";
    secretField.hidden = view.secretKept;
    forgetAtStart.hidden = !view.secretKept;
    forgetInSession.hidden = !view.secretKept;
    if (!active) trainerLink = null;

    const requests = people.filter((p) => p.helpStatus !== "none").sort((a, b) => a.helpSince! - b.helpSince! || byName(a, b));
    document.title = requests.length > 0 ? `(${requests.length}) ${title}` : title;

    const ends = view.expiresAt === null ? "" : formatDate(view.expiresAt);
    setText(facts, t(countedKey("trainer-facts", people.length), { count: String(people.length), date: ends }));
    offline.hidden = view.status !== "offline";
    if (view.status === "live") setLabel(status, statusText(view), "live");
    else if (view.status === "offline") setLabel(status, t("short-offline"), "offline");
    else setLabel(status, statusText(view), "clock");
    setText(joiningTitle, t(view.joining ? "trainer-joining-open" : "trainer-joining-closed"));
    setLabel(joining, t(view.joining ? "trainer-close-joining" : "trainer-open-joining"));
    showEndTitle();
    unreadable.hidden = view.unreadable === 0;
    setText(unreadableText, t("trainer-unreadable", { count: String(view.unreadable) }));
    removeUnlisted.element.hidden = view.unlisted === 0;
    if (view.unlisted === 0) removeUnlisted.reset();
    else removeUnlisted.label = t("trainer-remove-unreadable", { count: String(view.unlisted) });

    ownNote.hidden = trainerLink === null;
    // The field is not left in the page, so that a hidden link cannot be read from it.
    if (trainerLink === null) ownField.remove();
    else if (!ownField.isConnected) ownWarning.after(ownField);
    ownLink.value = trainerLink ?? "";

    setText(helpCount, String(requests.length));
    showRequests(requests, (p) => p.id);

    nobody.hidden = people.length > 0;
    lists.hidden = people.length === 0;
    showRows([...people].sort(ORDERS[sort]), (p) => p.id);

    const messages = people
      .flatMap((p) =>
        p.state.messages.map(
          (m): Sent => ({
            key: `${p.id} ${m.id}`,
            from: nameOf(p),
            place: m.place,
            time: p.messageTimes[m.id]!,
            text: m.text,
            fresh: p.newMessages.includes(m.id),
          }),
        ),
      )
      .sort((a, b) => b.time - a.time);
    const fresh = messages.filter((m) => m.fresh).length;
    newCount.hidden = fresh === 0;
    setText(newCount, t("trainer-new-count", { count: String(fresh) }));
    markAll.hidden = fresh === 0;
    showMessages(messages, (m) => m.key);

    // The part that had the focus can be gone.
    const now = document.activeElement;
    const isGone = now === null || now === document.body || now.closest("[hidden]") !== null;
    if (isGone && inPanel) sessionPanel.title.focus({ preventScroll: true });
    else if (isGone && inPage) root.focus({ preventScroll: true });
  }

  // Many changes can arrive together, such as after "Mark all as seen", and one drawing covers them.
  let drawing = false;
  trainer.onChange((next) => {
    view = next;
    if (drawing) return;
    drawing = true;
    setTimeout(() => {
      drawing = false;
      steadily(root, render);
      announce();
    });
  });
  setInterval(() => steadily(root, render), TICK);
  render();
}

/** The filter puts the opening page beside this script. A script that is part of the document has no folder. */
function findOpeningPage(): URL | null {
  const { src } = document.currentScript as HTMLScriptElement;
  if (src === "" || !onThisSite(new URL(src))) return null;
  return new URL("checkin-open.html", src);
}

// Read now, because `currentScript` is null once the script ends.
const openingPage = findOpeningPage();

/** Leaves no private key where a later script of the page can read it. */
function takeLink(): Link {
  const api = window.quartoCheckin;
  const link = api?.link ?? null;
  if (api && link?.kind === "trainer") api.link = null;
  return link;
}

async function main(config: CheckinConfig, root: HTMLElement, link: Link): Promise<void> {
  const t = translator(config.text);
  const tell = (text: string) => root.replaceChildren(h("p", { class: "checkin-error", role: "alert" }, text));
  const store = await openStore(siteRoot());
  if (store === null) return void tell(t("trainer-no-storage"));
  try {
    const trainer = await startTrainer({
      config,
      link,
      store,
      relay: relayClient(config.relay),
      clock: systemClock,
      pageUrl: new URL(location.href),
      openingPage,
    });
    mountTrainer(root, trainer, t);
  } catch (error) {
    console.error(error);
    tell(reason(t, error));
  }
}

whenParsed(() => {
  const root = document.querySelector<HTMLElement>(".checkin-trainer");
  if (!root) return;
  root.classList.add("checkin-ui");
  void main(readConfig(), root, takeLink());
});
