// The button at the bottom of the page, and the panel of a participant that it opens.
import { SealError } from "../../shared/crypto";
import { LIMITS } from "../../shared/protocol";
import type { CheckinConfig } from "../config";
import { fitsLength, NO_VIEW, type Participant, type View } from "../participant";
import { RelayFailure } from "../relay-client";
import { noticeContent } from "./notice";
import { takeCorners } from "./parts";
import { sidePanel } from "./side-panel";
import { button, formatDate, h, setLabel, submitButton, translator } from "./text";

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
    if (error instanceof RelayFailure) return t("relay-failed", { reason: error.message });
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
  const deadline = h("p");
  const submitJoin = () => {
    const name = checkedName(joinName, joinError);
    if (name !== null) void attempt(joinError, () => participant!.join(name));
  };
  const joinForm = form(
    submitJoin,
    field(t("name"), joinName, joinError),
    joinError,
    h(
      "div",
      { class: "checkin-actions" },
      button(t("not-now"), close, "quiet"),
      submitButton(t("join"), "main"),
    ),
  );
  const closed = h("p", {}, t("joining-closed"));
  const invited = h("div", {}, h("p", {}, t("invitation")), deadline, joinForm, closed);

  // After joining.

  const rename = nameInput();
  const renameError = errorText();
  const renameForm = form(
    () => {
      const name = checkedName(rename, renameError);
      if (name !== null) void attempt(renameError, () => participant!.rename(name));
    },
    field(t("name"), rename, renameError),
    submitButton(t("change-name")),
    renameError,
  );

  const helpError = errorText();
  const help = button(
    "",
    () => {
      if (view().help === "none") void attempt(helpError, () => participant!.askHelp());
    },
    "main",
  );
  const cancelHelp = button(t("cancel-help"), () => {
    help.focus();
    void attempt(helpError, () => participant!.cancelHelp());
  });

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
    h("p", {}, t("no-passwords")),
    submitButton(t("send")),
    messageError,
  );

  const data = h("pre", { tabindex: "0" });
  const download = button(t("download"), () => {
    const address = URL.createObjectURL(new Blob([data.textContent!], { type: "application/json" }));
    h("a", { href: address, download: "checkin-data.json" }).click();
    setTimeout(() => URL.revokeObjectURL(address));
  });
  const myData = h("div", { id: "checkin-data" }, data, download);
  myData.hidden = true;

  const pause = button("", () => {
    void attempt(generalError, () => participant!.setPaused(!view().paused));
  });
  const showData = button(t("my-data"), () => {
    myData.hidden = !myData.hidden;
    showData.setAttribute("aria-expanded", String(!myData.hidden));
    render();
  });
  showData.setAttribute("aria-expanded", "false");
  showData.setAttribute("aria-controls", myData.id);
  const generalError = errorText();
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
  const stay = button(t("cancel"), () => askLeave(false), "main");
  const leaveNow = async () => {
    if (await attempt(generalError, () => participant!.leave())) {
      close();
      // Last, because a modal dialog that closes takes its news with it.
      panel.announce(t("left"));
    }
  };
  controls.append(pause, showData, leave);
  confirmLeave.append(
    h("p", { id: "checkin-leave-question" }, t("leave-question")),
    h("div", { class: "checkin-actions" }, stay, button(t("leave-yes"), () => void leaveNow())),
  );
  confirmLeave.hidden = true;

  const joined = h(
    "div",
    {},
    renameForm,
    h("div", { class: "checkin-actions" }, help, cancelHelp),
    helpError,
    messageForm,
    list,
    controls,
    confirmLeave,
    generalError,
    myData,
  );

  // The end, the failures, and the notice.

  const state = h("p", { class: "checkin-state" });
  const dismiss = button(t("dismiss"), () => {
    void attempt(generalError, () => participant!.leave()).then(close);
  }, "main");
  const notice = h("div", { class: "checkin-notice", id: "checkin-notice" });
  notice.hidden = true;
  const details = button(t("details"), () => {
    notice.hidden = !notice.hidden;
    details.setAttribute("aria-expanded", String(!notice.hidden));
  });
  details.setAttribute("aria-expanded", "false");
  details.setAttribute("aria-controls", notice.id);

  panel.body.append(state, invited, joined, dismiss, details, notice);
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
        const state = h("span");
        const remove = button(t("delete"), () => {
          message.focus();
          void attempt(messageError, () => participant!.deleteMessage(id));
        }, "quiet");
        shown = { item: h("li", {}, state, h("span", { class: "checkin-message" }, text), remove), seen: state };
        items.set(id, shown);
        list.append(shown.item);
      }
      shown.seen.textContent = t(seen ? "seen" : "sent");
    }
  }

  function render() {
    const current = view();
    const { status, joined: isJoined, expiresAt, region, joining } = current;
    const inPanel = panel.element.contains(document.activeElement);

    launcher.hidden = status === "none" && !failure;
    const short = summary(current);
    setLabel(launcher, short === "" ? t("title") : `${t("title")}: ${short}`, "help");
    if (launcher.hidden) close();

    invited.hidden = status !== "invited";
    joined.hidden = !isJoined;
    dismiss.hidden = status !== "over" && status !== "removed";
    const quiet = status === "none" || status === "invited";
    const told = status === "offline" && !isJoined ? "unreachable" : status;
    state.textContent = failure ?? (quiet ? "" : t(`state-${told}`));
    state.hidden = state.textContent === "";

    const facts = expiresAt === null ? "" : JSON.stringify([expiresAt, region]);
    if (facts !== shownFacts) {
      shownFacts = facts;
      notice.replaceChildren(...(expiresAt === null ? [] : [noticeContent(config, { region, expiresAt })]));
      if (expiresAt !== null) deadline.textContent = t("deleted-on", { date: formatDate(expiresAt) });
    }
    details.hidden = facts === "";
    if (facts === "") notice.hidden = true;
    joinForm.hidden = !joining;
    closed.hidden = joining;

    if (isJoined) {
      // A name that is being typed stays.
      if (current.name !== shownName) rename.value = shownName = current.name;
      setLabel(help, current.help === "none" ? t("help") : t(`help-${current.help}`));
      help.setAttribute("aria-disabled", String(current.help !== "none"));
      cancelHelp.hidden = current.help === "none";
      setLabel(pause, t(current.paused ? "resume" : "pause"));
      showMessages(current);
      if (!myData.hidden) data.textContent = JSON.stringify(participant!.data(), null, 2);
    } else {
      shownName = "";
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
