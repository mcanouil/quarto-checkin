// The button at the bottom of the page, and the panel of a participant that it opens.
import { SealError } from "../../shared/crypto";
import { LIMITS } from "../../shared/protocol";
import type { CheckinConfig } from "../config";
import type { Participant, View } from "../participant";
import { RelayFailure } from "../relay-client";
import { noticeContent } from "./notice";
import { button, formatDate, h, translator } from "./text";

const NOTHING: View = {
  status: "none",
  name: "",
  help: "none",
  messages: [],
  expiresAt: null,
  region: null,
  joining: false,
};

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
  const view = () => participant?.view ?? NOTHING;

  // The frame.

  const launcher = h("button", { type: "button", class: "checkin-launcher", "aria-expanded": "false" });
  const heading = h("h2", { id: "checkin-title", tabindex: "-1" }, t("title"));
  const panel = h("div", { class: "checkin-panel", role: "dialog", "aria-labelledby": "checkin-title" });
  const announcer = h("div", { class: "checkin-announcer", role: "status" });
  panel.hidden = true;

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
    if (name !== "" && name.length <= LIMITS.name) return name;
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
      button(t("not-now"), () => close()),
      h("button", { type: "submit", class: "checkin-button checkin-primary" }, t("join")),
    ),
  );
  const closed = h("p", {}, t("joining-closed"));
  const invited = h("div", {}, h("p", {}, t("invitation")), deadline, joinForm, closed);

  // After joining.

  const sharing = h("p", { class: "checkin-state" });
  const rename = nameInput();
  const renameError = errorText();
  const renameForm = form(
    () => {
      const name = checkedName(rename, renameError);
      if (name !== null) void attempt(renameError, () => participant!.rename(name));
    },
    field(t("name"), rename, renameError),
    h("button", { type: "submit", class: "checkin-button" }, t("change-name")),
    renameError,
  );

  const helpError = errorText();
  const help = button(
    "",
    () => {
      if (view().help === "none") void attempt(helpError, () => participant!.askHelp());
    },
    "checkin-button checkin-primary",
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
    h("p", { class: "checkin-hint" }, t("no-passwords")),
    h("button", { type: "submit", class: "checkin-button" }, t("send")),
    messageError,
  );

  const data = h("pre", { tabindex: "0" });
  const download = button(t("download"), () => {
    const address = URL.createObjectURL(new Blob([data.textContent!], { type: "application/json" }));
    h("a", { href: address, download: "checkin-data.json" }).click();
    setTimeout(() => URL.revokeObjectURL(address));
  });
  const myData = h("div", {}, data, download);
  myData.hidden = true;

  const pause = button("", () => {
    void attempt(generalError, () => participant!.setPaused(pause.dataset.paused !== "true"));
  });
  const showData = button(t("my-data"), () => {
    myData.hidden = !myData.hidden;
    showData.setAttribute("aria-expanded", String(!myData.hidden));
    render();
  });
  showData.setAttribute("aria-expanded", "false");
  const generalError = errorText();
  const controls = h("div", { class: "checkin-actions" });
  const confirmLeave = h("div", { role: "group", "aria-labelledby": "checkin-leave-question" });
  const askLeave = (asking: boolean) => {
    confirmLeave.hidden = !asking;
    controls.hidden = asking;
    (asking ? stay : leave).focus();
  };
  const leave = button(t("leave"), () => askLeave(true));
  const stay = button(t("cancel"), () => askLeave(false));
  const leaveNow = async () => {
    if (await attempt(generalError, () => participant!.leave())) {
      announce(t("left"));
      askLeave(false);
      close();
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
    sharing,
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
  });
  const notice = h("div", { class: "checkin-notice", id: "checkin-notice" });
  notice.hidden = true;
  const details = button(t("details"), () => {
    notice.hidden = !notice.hidden;
    details.setAttribute("aria-expanded", String(!notice.hidden));
  });
  details.setAttribute("aria-expanded", "false");
  details.setAttribute("aria-controls", notice.id);

  panel.append(
    h("div", { class: "checkin-head" }, heading, button(t("close"), () => close())),
    state,
    invited,
    joined,
    dismiss,
    details,
    notice,
  );
  document.body.append(h("div", { class: "checkin-ui" }, announcer, panel, launcher));

  // Showing the view.

  let shownName = "";
  let shownMessages = "";
  let shownFacts = "";

  /** The status in a few words, for the closed button and for screen readers. */
  function summary({ status, help }: View): string {
    if (status === "over" || status === "removed" || status === "offline") return t(`short-${status}`);
    if (help !== "none") return t(`help-${help}`);
    return status === "paused" ? t("short-paused") : "";
  }

  function announce(text: string) {
    announcer.textContent = text;
  }

  function showMessages({ messages }: View) {
    const next = JSON.stringify(messages);
    if (next === shownMessages) return;
    shownMessages = next;
    list.replaceChildren(
      ...messages.map(({ id, text, seen }) =>
        h(
          "li",
          {},
          h("span", { class: "checkin-hint" }, t(seen ? "seen" : "sent")),
          h("span", { class: "checkin-message" }, text),
          button(t("delete"), () => {
            message.focus();
            void attempt(messageError, () => participant!.deleteMessage(id));
          }),
        ),
      ),
    );
  }

  function render() {
    const current = view();
    const { status, expiresAt, region, joining } = current;
    const inPanel = panel.contains(document.activeElement);
    const isJoined = (status === "sharing" || status === "paused" || status === "offline") && current.name !== "";

    launcher.hidden = status === "none" && !failure;
    const short = summary(current);
    launcher.textContent = short === "" ? t("title") : `${t("title")}: ${short}`;
    if (launcher.hidden) panel.hidden = true;

    invited.hidden = status !== "invited";
    joined.hidden = !isJoined;
    dismiss.hidden = status !== "over" && status !== "removed";
    state.textContent =
      failure ??
      (status === "over" || status === "removed"
        ? t(`state-${status}`)
        : status === "offline"
          ? t(isJoined ? "state-offline" : "state-unreachable")
          : status === "paused"
            ? t("state-paused")
            : "");
    state.hidden = state.textContent === "";

    const facts = expiresAt === null ? "" : JSON.stringify([expiresAt, region]);
    if (facts !== shownFacts) {
      shownFacts = facts;
      notice.replaceChildren(...(expiresAt === null ? [] : [noticeContent(config, { region, expiresAt })]));
    }
    details.hidden = facts === "";
    if (facts === "") notice.hidden = true;
    if (expiresAt !== null) deadline.textContent = t("deleted-on", { date: formatDate(expiresAt) });
    joinForm.hidden = !joining;
    closed.hidden = joining;

    if (isJoined) {
      // A name that is being typed stays.
      if (current.name !== shownName) rename.value = shownName = current.name;
      sharing.textContent = status === "sharing" ? t("state-sharing") : "";
      help.textContent = current.help === "none" ? t("help") : t(`help-${current.help}`);
      help.setAttribute("aria-disabled", String(current.help !== "none"));
      cancelHelp.hidden = current.help === "none";
      // Offline hides whether sharing is paused, so the state to send tells.
      const paused = participant!.data().paused;
      pause.dataset.paused = String(paused);
      pause.textContent = t(paused ? "resume" : "pause");
      showMessages(current);
      if (!myData.hidden) data.textContent = JSON.stringify(participant!.data(), null, 2);
    } else {
      shownName = "";
    }

    // The part that had the focus can be gone.
    if (inPanel && !panel.hidden && (!panel.contains(document.activeElement) || document.activeElement!.closest("[hidden]"))) {
      heading.focus();
    }
  }

  function show() {
    panel.hidden = false;
    launcher.setAttribute("aria-expanded", "true");
    render();
    (view().status === "invited" && !joinForm.hidden ? joinName : heading).focus();
  }

  function close() {
    panel.hidden = true;
    launcher.setAttribute("aria-expanded", "false");
    if (!launcher.hidden) launcher.focus();
  }

  launcher.addEventListener("click", () => (panel.hidden ? show() : close()));
  panel.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    close();
  });

  let last = view();
  participant?.onChange((next) => {
    const seen = next.messages.filter((message) => message.seen).length;
    const before = last.messages.filter((message) => message.seen).length;
    if (summary(next) !== summary(last)) announce(summary(next) || t("state-sharing"));
    else if (seen > before) announce(t("message-seen"));
    last = next;
    render();
  });

  render();
  if (a.open && !launcher.hidden) show();
}
