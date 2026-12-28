// The button at the bottom of the page, and the panel of a participant that it opens.
import { SealError } from "../../shared/crypto";
import { LIMITS, type ParticipantState } from "../../shared/protocol";
import type { CheckinConfig } from "../config";
import { quietFrom } from "../derived";
import { fitsLength, NO_VIEW, type Participant, type View } from "../participant";
import { RelayFailure } from "../relay-client";
import { relayText } from "./failure";
import { icon } from "./icons";
import { noticeContent } from "./notice";
import { area, note, takeCorners } from "./parts";
import { sidePanel } from "./side-panel";
import { button, formatDate, h, placeText, setLabel, setText, submitButton, translator } from "./text";

export function mountPanel(a: {
  participant: Participant | null;
  config: CheckinConfig;
  storageRefused: boolean;
  /** Why there is no participant, when the join link cannot be used. */
  error?: string;
  /** Set when a join link opened the page. */
  open: boolean;
}): void {
  const { participant, config } = a;
  const t = translator(config.text);
  const failure = a.storageRefused ? t("no-storage") : a.error;
  const view = () => participant?.view ?? NO_VIEW;

  // The frame.

  takeCorners();
  const launcher = button("", () => show(), "main");
  launcher.classList.add("checkin-launcher");
  const panel = sidePanel({
    id: "checkin-panel",
    title: t("title"),
    closeLabel: t("close"),
    opener: launcher,
    onClose() {
      launcher.classList.remove("checkin-away");
      showQuestion(false);
    },
  });
  const close = () => panel.close();

  // Errors and fields.

  let errors = 0;
  const errorText = () => h("p", { class: "checkin-error", role: "alert", id: `checkin-error-${++errors}` });

  function field(label: string, control: HTMLInputElement | HTMLTextAreaElement, error: HTMLElement) {
    control.setAttribute("aria-describedby", error.id);
    control.addEventListener("input", () => fail(error, "", control));
    return h("label", { class: "checkin-field" }, label, control);
  }

  function fail(error: HTMLElement, text: string, control?: HTMLElement) {
    error.textContent = text;
    if (text === "") control?.removeAttribute("aria-invalid");
    else control?.setAttribute("aria-invalid", "true");
  }

  function reason(error: unknown): string {
    if (error instanceof SealError) return t("too-large");
    if (error instanceof RelayFailure) return relayText(t, error);
    console.error(error);
    return t("failed");
  }

  /** Runs one action, and shows why it failed. Resolves to whether it succeeded. */
  async function attempt(error: HTMLElement, action: () => Promise<void>): Promise<boolean> {
    fail(error, "");
    try {
      await action();
      return true;
    } catch (caught) {
      fail(error, reason(caught));
      return false;
    }
  }

  function form(submit: () => void, ...children: Node[]) {
    const element = h("form", { novalidate: "" }, ...children);
    element.addEventListener("submit", (event) => {
      event.preventDefault();
      submit();
    });
    return element;
  }

  const nameInput = () => h("input", { type: "text", autocomplete: "off" });

  function checkedName(input: HTMLInputElement, error: HTMLElement): string | null {
    const name = input.value.trim();
    if (fitsLength(name, LIMITS.name)) return name;
    fail(error, t("name-error"), input);
    input.focus();
    return null;
  }

  // Before joining.

  const joinName = nameInput();
  const joinError = errorText();
  const deadline = h("p", { class: "checkin-with-icon" });
  const submitJoin = () => {
    const name = checkedName(joinName, joinError);
    if (name !== null) void attempt(joinError, () => participant!.join(name));
  };
  const join = submitButton(t("join"), "main");
  join.classList.add("checkin-wide");
  const joinForm = form(
    submitJoin,
    field(t("your-name"), joinName, joinError),
    joinError,
    join,
    h("div", { class: "checkin-centred" }, button(t("not-now"), close, "quiet")),
  );
  const closed = note("warning", t("joining-closed"));
  const invited = h("div", { class: "checkin-stack" }, h("p", {}, t("invitation")), deadline, joinForm, closed);

  // After joining: the notes, help, and messages.

  const offline = note("offline", t("state-offline"));
  offline.classList.add("checkin-error");
  const paused = note("pause", t("state-paused"));

  const helpError = errorText();
  const help = button(t("help"), () => void attempt(helpError, () => participant!.askHelp()), "main", "help");
  help.classList.add("checkin-wide");
  const helpText = h("strong", { class: "checkin-with-icon" });
  const cancelHelp = button(t("cancel-help"), () => void attempt(helpError, () => participant!.cancelHelp()));
  const helpNote = h("div", { class: "checkin-note checkin-request" }, helpText, cancelHelp);

  const message = h("textarea", { rows: "3", maxlength: String(LIMITS.message) });
  const messageError = errorText();
  const list = h("ul", { class: "checkin-messages" });
  const sendMessage = async () => {
    const text = message.value;
    if (text.trim() === "") return fail(messageError, t("message-empty"), message);
    if (view().messages.length >= LIMITS.messages) return fail(messageError, t("too-many"), message);
    if (await attempt(messageError, () => participant!.send(text))) {
      // Text typed in the meantime stays.
      if (message.value === text) message.value = "";
    }
  };
  const messageForm = form(
    () => void sendMessage(),
    field(t("message"), message, messageError),
    messageError,
    h("div", { class: "checkin-send" }, h("small", {}, t("no-passwords")), submitButton(t("send"))),
  );

  // After joining: the areas.

  const rename = nameInput();
  const renameError = errorText();
  const renameForm = form(
    () => {
      const name = checkedName(rename, renameError);
      if (name !== null) void attempt(renameError, () => participant!.rename(name));
    },
    field(t("name"), rename, renameError),
    renameError,
    submitButton(t("change-name")),
  );

  const facts = h("dl", { class: "checkin-facts" });
  let shownData = "";
  function showData() {
    const data = participant!.data();
    const { lastChange, tag } = view();
    // The time of the next send changes each time, and the list does not show it.
    const key = JSON.stringify([{ ...data, sentAt: 0 }, lastChange, tag]);
    if (key === shownData) return;
    shownData = key;
    facts.replaceChildren(...factsOf(data, lastChange, tag));
  }

  function factsOf(
    { name, paused, place, progress, help, messages }: ParticipantState,
    lastChange: number,
    tag: string,
  ): HTMLElement[] {
    const of = (done: number, total: number) => t("trainer-of", { done: String(done), total: String(total) });
    const from = (page: Parameters<typeof placeText>[0]) => h("small", {}, t("sent-from", { page: placeText(page) }));
    const entry = (label: string, ...values: (Node | string)[][]) => [
      h("dt", {}, label),
      ...values.map((value) => h("dd", {}, ...value)),
    ];
    const done = progress?.modules.filter((module) => module.total > 0 && module.opened >= module.total).length ?? 0;
    const known = lastChange > 0;
    const quiet = paused
      ? t("data-quiet-paused")
      : known && t("data-quiet-from", { date: formatDate(quietFrom(lastChange)) });
    return [
      ...entry(t("name"), [name]),
      ...entry(t("data-page"), [place ? placeText(place) : t("trainer-not-shared")]),
      ...entry(t("data-boxes"), [progress ? of(progress.boxes.ticked, progress.boxes.total) : t("trainer-not-shared")]),
      ...entry(t("data-modules"), [progress ? of(done, progress.modules.length) : t("trainer-not-shared")]),
      ...entry(t("data-help"), help ? [from(help.place)] : [t("none")]),
      ...entry(
        t("data-messages"),
        ...(messages.length === 0 ? [[t("none")]] : messages.map(({ text, place }) => [text, from(place)])),
      ),
      ...(known ? entry(t("trainer-column-change"), [formatDate(lastChange)]) : []),
      ...(quiet ? entry(t("data-quiet", { mark: t("trainer-quiet") }), [quiet]) : []),
      ...entry(t("data-tag"), [t("data-tag-text", { tag })]),
    ];
  }

  const download = button(t("download"), () => {
    const content = JSON.stringify(participant!.data(), null, 2);
    const address = URL.createObjectURL(new Blob([content], { type: "application/json" }));
    h("a", { href: address, download: "checkin-data.json" }).click();
    setTimeout(() => URL.revokeObjectURL(address));
  });

  const notice = h("div", { class: "checkin-notice" });
  const nameArea = area(t("your-name"), renameForm);
  const dataArea = area(t("my-data"), facts, h("div", {}, download));
  // A closed area is not filled, and it is up to date when it opens.
  dataArea.addEventListener("toggle", () => {
    if (dataArea.open && view().joined) showData();
  });
  const noticeArea = area(t("details"), notice);

  const joined = h("div", { class: "checkin-stack" }, offline, paused, help, helpNote, helpError, messageForm, list);

  // After joining: the foot.

  const footError = errorText();
  const pause = button("", () => {
    void attempt(footError, () => participant!.setPaused(!view().paused));
  });
  const controls = h("div", { class: "checkin-actions" });
  const confirmLeave = h("div", { role: "group", "aria-labelledby": "checkin-leave-question" });
  const showQuestion = (asking: boolean) => {
    confirmLeave.hidden = !asking;
    controls.hidden = asking;
  };
  const askLeave = (asking: boolean) => {
    showQuestion(asking);
    (asking ? stay : leave).focus();
  };
  const leave = button(t("leave"), () => askLeave(true), "quiet");
  const stay = button(t("stay"), () => askLeave(false), "main");
  const leaveNow = async () => {
    if (await attempt(footError, () => participant!.leave())) {
      close();
      // Last, because a modal dialog that closes takes its news with it.
      panel.announce(t("left"));
    }
  };
  controls.append(pause, leave);
  confirmLeave.append(
    h("strong", { id: "checkin-leave-question" }, t("leave-question")),
    h("p", {}, t("leave-text")),
    h("div", { class: "checkin-actions" }, stay, button(t("leave-yes"), () => void leaveNow())),
  );
  confirmLeave.hidden = true;

  // The end and the failures.

  const state = note("warning", "");
  const stateText = state.lastElementChild!;
  const endError = errorText();
  const dismiss = button(t("dismiss"), () => {
    void attempt(endError, () => participant!.leave()).then((done) => {
      if (done) close();
    });
  }, "main");
  const ended = h("div", { class: "checkin-stack" }, state, h("div", {}, dismiss), endError);

  panel.body.append(ended, invited, joined, h("div", {}, nameArea, dataArea, noticeArea));
  panel.foot.append(controls, confirmLeave, footError);
  panel.element.after(launcher);

  // Showing the view.

  let shownName = "";
  const items = new Map<string, { item: HTMLElement; seen: HTMLElement }>();
  let shownFacts = "";

  /** The status in a few words, for the closed button and for screen readers. Empty when there is nothing to tell. */
  function summary({ status, help }: View): string {
    if (status === "over" || status === "removed" || status === "offline") return t(`short-${status}`);
    if (help !== "none") return t(`help-${help}`);
    return status === "paused" ? t("short-paused") : "";
  }

  /** Elements stay while their message does, so that the focus stays on its button. */
  function showMessages({ messages }: View) {
    for (const [id, { item }] of items) {
      if (messages.some((message) => message.id === id)) continue;
      item.remove();
      items.delete(id);
    }
    for (const { id, text, seen } of messages) {
      let shown = items.get(id);
      if (!shown) {
        const state = h("span", { class: "checkin-tag" });
        const remove = button(t("delete"), () => {
          message.focus();
          void attempt(messageError, () => participant!.deleteMessage(id));
        }, "quiet");
        shown = { item: h("li", {}, h("span", { class: "checkin-message" }, text), state, remove), seen: state };
        items.set(id, shown);
        list.append(shown.item);
      }
      setLabel(shown.seen, t(seen ? "seen" : "sent"), seen ? "seen" : "done");
    }
  }

  function render() {
    const current = view();
    const { status, joined: isJoined, expiresAt, region, joining } = current;
    const focused = document.activeElement;
    const inPanel = panel.element.contains(focused);

    launcher.hidden = status === "none" && !failure;
    const short = summary(current);
    setLabel(launcher, short === "" ? t("title") : `${t("title")}: ${short}`, "help");
    if (launcher.hidden) close();

    const title = isJoined ? current.name : status === "invited" ? t("join-title") : t("title");
    setText(panel.title, title);
    if (!isJoined) panel.status.replaceChildren();
    else if (status === "offline") setLabel(panel.status, t("short-offline"), "offline");
    else if (current.paused) setLabel(panel.status, t("short-paused"), "pause");
    else setLabel(panel.status, t("state-sharing"), "live");

    const isOver = status === "over" || status === "removed";
    const unreachable = status === "offline" && !isJoined;
    const reasonText =
      failure ?? (isOver ? t(`state-${status}`) : unreachable ? t("state-unreachable") : "");
    ended.hidden = reasonText === "";
    dismiss.parentElement!.hidden = !isOver;
    state.classList.toggle("checkin-error", !isOver);
    setText(stateText, reasonText);
    const stateIcon = status === "over" ? "done" : "warning";
    if (state.dataset.icon !== stateIcon) {
      state.dataset.icon = stateIcon;
      state.firstElementChild!.replaceWith(icon(stateIcon));
    }

    invited.hidden = status !== "invited";
    joinForm.hidden = !joining;
    closed.hidden = joining;

    const factsKey = expiresAt === null ? "" : JSON.stringify([expiresAt, region]);
    if (factsKey !== shownFacts) {
      shownFacts = factsKey;
      notice.replaceChildren(...(expiresAt === null ? [] : [noticeContent(config, { region, expiresAt })]));
      if (expiresAt !== null) setLabel(deadline, t("deleted-on", { date: formatDate(expiresAt) }), "clock");
    }
    noticeArea.hidden = factsKey === "" || isOver;

    joined.hidden = nameArea.hidden = dataArea.hidden = panel.foot.hidden = !isJoined;
    if (isJoined) {
      // A name that is being typed stays.
      if (current.name !== shownName) rename.value = shownName = current.name;
      offline.hidden = status !== "offline";
      paused.hidden = !current.paused;
      help.hidden = current.help !== "none";
      helpNote.hidden = current.help === "none";
      if (current.help !== "none") {
        setLabel(helpText, t(`help-${current.help}`), current.help === "seen" ? "seen" : "clock");
      }
      setLabel(pause, t(current.paused ? "resume" : "pause"), current.paused ? "live" : "pause");
      showMessages(current);
      if (dataArea.open) showData();
      // The request and the button that asks for it take the place of each other.
      if (focused === help && help.hidden) cancelHelp.focus();
      if (focused === cancelHelp && helpNote.hidden) help.focus();
    } else {
      shownName = "";
      shownData = "";
      showQuestion(false);
    }

    // The part that had the focus can be gone.
    if (inPanel && panel.isOpen && (!panel.element.contains(document.activeElement) || document.activeElement!.closest("[hidden]"))) {
      panel.title.focus();
    }
  }

  function show() {
    launcher.classList.add("checkin-away");
    render();
    panel.open(view().status === "invited" && !joinForm.hidden ? joinName : undefined);
  }

  let last = view();
  const seenCount = ({ messages }: View) => messages.filter((message) => message.seen).length;
  participant?.onChange((next) => {
    if (summary(next) !== summary(last)) panel.announce(summary(next) || (next.status === "sharing" ? t("state-sharing") : ""));
    else if (seenCount(next) > seenCount(last)) panel.announce(t("message-seen"));
    last = next;
    render();
  });

  render();
  if (a.open && !launcher.hidden) show();
}
