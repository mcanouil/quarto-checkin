import { beforeEach, describe, expect, test } from "vitest";
import type { Link } from "../../src/browser/link";
import { startParticipant } from "../../src/browser/participant";
import { provide } from "../../src/browser/progress";
import { type RelayClient, RelayFailure } from "../../src/browser/relay-client";
import { SealError } from "../../src/shared/crypto";
import { LIMITS } from "../../src/shared/protocol";
import { FakeBrowser, FakeClock, FakePage, FakeProvider, FakeRelay, settle, together } from "./fakes";

const SECOND = 1000;
const HOUR = 3_600_000;
/** docs/limits.qmd gives these two numbers. */
const FULL_SESSION_WAITING_8_HOURS = 50_000;
const BUSY_PARTICIPANT_PER_HOUR = 240;

let clock: FakeClock;
let relay: FakeRelay;
let browser: FakeBrowser;
let page: FakePage;
let course: FakeProvider;

beforeEach(async () => {
  clock = new FakeClock();
  relay = await FakeRelay.start(clock);
  browser = new FakeBrowser();
  page = new FakePage();
  course = new FakeProvider();
  provide(course);
});

const linkTo = ({ sessionId }: FakeRelay): Link => ({ kind: "join", sessionId });
const joinLink = () => linkTo(relay);

/** Holds the sends on their way to the relay. Returns the function that lets them arrive. */
function hold(): () => void {
  let release!: () => void;
  relay.gate = new Promise((resolve) => {
    release = resolve;
  });
  return release;
}

/** Opens a page of the course in a tab of the browser. */
async function open(link: Link = null, tab = page, client = relay.client) {
  const participant = await startParticipant({ link, store: browser.tab(), relay: client, page: tab, clock });
  await settle();
  return participant;
}

async function joined() {
  const participant = await open(joinLink());
  await participant.join("Ada");
  await settle();
  return participant;
}

describe("before joining", () => {
  test("a page without a link contacts nothing", async () => {
    const participant = await open();
    await clock.advance(HOUR);
    expect(participant.view.status).toBe("none");
    expect(relay.calls).toEqual([]);
  });

  test("a trainer link does not concern the participant", async () => {
    const { view } = await open({ kind: "trainer", sessionId: relay.sessionId, scalar: "s" });
    expect(view.status).toBe("none");
    expect(relay.calls).toEqual([]);
  });

  test("a join link asks for the session and the region only", async () => {
    const participant = await open(joinLink());
    page.use("Other");
    course.tick();
    await clock.advance(HOUR);
    expect([...relay.calls].sort()).toEqual(["info", "session"]);
    expect(participant.view).toEqual({
      status: "invited",
      joined: false,
      paused: false,
      name: "",
      help: "none",
      messages: [],
      expiresAt: relay.expiresAt,
      region: "eu",
      joining: true,
      lastChange: 0,
      tag: "",
    });
  });

  test("the invitation stays on the next page, without a new request", async () => {
    await open(joinLink());
    relay.calls.length = 0;
    expect((await open()).view).toMatchObject({ status: "invited", region: "eu" });
    expect(relay.calls).toEqual([]);
  });

  test("a public key that is not the one of the link stops everything", async () => {
    const other = await FakeRelay.start(clock);
    relay.publicKey = other.publicKey;
    await expect(open(joinLink())).rejects.toThrow("does not match the join link");
    expect(browser.records.size).toBe(0);
  });

  test("a link to a session that is over says so", async () => {
    relay.failures.set("session", "not-found");
    expect((await open(joinLink())).view.status).toBe("over");
  });

  test("a link opened offline is tried again, also on the next page", async () => {
    relay.failures.set("*", "offline");
    await open(joinLink());
    const participant = await open();
    expect(participant.view.status).toBe("offline");
    relay.failures.clear();
    await clock.advance(2 * SECOND);
    expect(participant.view.status).toBe("invited");
  });
});

describe("joining", () => {
  test("the view has the tag of the person, and the time of the last state that the relay took", async () => {
    const participant = await joined();
    const [id] = [...relay.rows.keys()];
    const taken = clock.now();
    expect(participant.view).toMatchObject({ tag: id!.slice(0, 2), lastChange: taken });
    relay.failures.set("*", "offline");
    await clock.advance(HOUR);
    await participant.askHelp();
    await settle();
    expect(participant.view).toMatchObject({ status: "offline", lastChange: taken });
    relay.failures.clear();
    await clock.advance(60 * SECOND);
    expect(participant.view.lastChange).toBeGreaterThan(taken);
  });

  test("a participant that was stored without the time of the last state has no time until the next one", async () => {
    await joined();
    for (const [key, record] of browser.records) {
      const { deliveredAt, ...stored } = record as { deliveredAt: number };
      browser.records.set(key, stored);
    }
    const participant = await open();
    expect(participant.view.lastChange).toBe(0);
    await participant.askHelp();
    await settle();
    expect(participant.view.lastChange).toBe(clock.now());
  });

  test("sends the name, the place and the progress", async () => {
    const participant = await joined();
    expect(participant.view).toMatchObject({ status: "sharing", name: "Ada" });
    expect(await relay.state()).toEqual({
      name: "Ada",
      sentAt: clock.now(),
      paused: false,
      place: { title: "Setup", path: "/Setup.html", heading: null },
      progress: course.progress,
      help: null,
      messages: [],
    });
    expect(participant.data()).toEqual(await relay.state());
  });

  test("the private key cannot be exported", async () => {
    await joined();
    const saved = [...browser.records.values()][0] as { person: { keys: CryptoKeyPair } };
    expect(saved.person.keys.privateKey.extractable).toBe(false);
  });

  test("a blank or a long name is refused, and nothing is sent", async () => {
    const participant = await open(joinLink());
    await expect(participant.join("  ")).rejects.toThrow(RangeError);
    await expect(participant.join("a".repeat(LIMITS.name + 1))).rejects.toThrow(RangeError);
    expect(relay.sent).toEqual([]);
  });

  test("a closed session refuses, and the person has not joined", async () => {
    const participant = await open(joinLink());
    relay.joining = false;
    await expect(participant.join("Ada")).rejects.toMatchObject({ code: "closed" });
    expect(participant.view).toMatchObject({ status: "invited", joining: false, name: "" });
    await clock.advance(HOUR);
    expect(relay.sent).toHaveLength(1);
  });

  test("a second try after a lost connection is the same participant", async () => {
    const participant = await open(joinLink());
    relay.failures.set("putState", "offline");
    await expect(participant.join("Ada")).rejects.toMatchObject({ code: "offline" });
    await clock.advance(HOUR);
    expect(relay.sent).toHaveLength(1);
    relay.failures.clear();
    await participant.join("Ada");
    expect(new Set(relay.sent.map(({ participantId }) => participantId)).size).toBe(1);
  });

  test("the link of the same session changes nothing for a person who joined", async () => {
    await joined();
    expect((await open(joinLink())).view).toMatchObject({ status: "sharing", name: "Ada" });
  });

  test("another session invites, and joining it leaves the first one", async () => {
    await joined();
    const next = await FakeRelay.start(clock);
    const participant = await open(linkTo(next), page, together(relay, next));
    expect(participant.view).toMatchObject({ status: "invited", name: "" });
    expect(next.sent).toEqual([]);
    await participant.join("Ada L.");
    expect(relay.rows.size).toBe(0);
    expect((await next.state()).name).toBe("Ada L.");
  });

  test("a link opened during a short failure is not lost to the sends of the first session", async () => {
    await joined();
    const next = await FakeRelay.start(clock);
    next.failures.set("*", "offline");
    const participant = await open(linkTo(next), page, together(relay, next));
    expect(participant.view.status).toBe("sharing");
    await participant.send("It fails");
    await settle();
    next.failures.clear();
    await clock.advance(5 * SECOND);
    expect(participant.view.status).toBe("invited");
  });

  test("a link that waits does not offer the invitation before it", async () => {
    await open(joinLink());
    const next = await FakeRelay.start(clock);
    next.failures.set("*", "offline");
    const participant = await open(linkTo(next), page, together(relay, next));
    expect(participant.view.status).toBe("offline");
    await expect(participant.join("Ada")).rejects.toThrow("Open a join link first");
    expect(relay.sent).toEqual([]);
  });

  test("a second tab with the same link does not disturb a join on its way", async () => {
    const first = await open(joinLink());
    const release = hold();
    const joining = first.join("Ada");
    await settle();
    await open(joinLink(), new FakePage());
    release();
    await joining;
    await settle();
    expect(first.view).toMatchObject({ status: "sharing", name: "Ada" });
    await first.askHelp();
    await settle();
    expect(await relay.state()).toMatchObject({ name: "Ada", help: { id: expect.any(String) } });
  });

  test("a join that fails late does not undo the join of another tab", async () => {
    const slow = await open(joinLink());
    const quick = await open(null, new FakePage());
    const release = hold();
    const late = slow.join("Ada");
    await settle();
    relay.gate = Promise.resolve();
    await quick.join("Ada");
    relay.failures.set("putState", "offline");
    release();
    await late;
    relay.failures.clear();
    await quick.askHelp();
    await settle();
    expect(slow.view.name).toBe("Ada");
    expect((await relay.state()).name).toBe("Ada");
  });

  test("two tabs with an invitation to a second session stay one participant", async () => {
    const next = await FakeRelay.start(clock);
    const client = together(relay, next);
    await (await open(joinLink(), page, client)).join("Ada");
    const first = await open(linkTo(next), page, client);
    const second = await open(linkTo(next), new FakePage(), client);
    await first.join("Ada");
    await first.send("It fails");
    await settle();
    expect(second.view).toMatchObject({ status: "sharing", messages: [{ text: "It fails" }] });
    expect((await next.state()).messages).toHaveLength(1);
  });

  test("a join whose reply was lost leaves no row when another link is opened", async () => {
    const { client } = relay;
    const lost: RelayClient = {
      ...client,
      putState: async (...sent) => {
        await client.putState(...sent);
        throw new RelayFailure("offline");
      },
    };
    const participant = await open(joinLink(), page, lost);
    await expect(participant.join("Ada")).rejects.toMatchObject({ code: "offline" });
    expect(relay.rows.size).toBe(1);
    const next = await FakeRelay.start(clock);
    await open(linkTo(next), page, together(relay, next));
    expect(relay.rows.size).toBe(0);
  });
});

describe("sending", () => {
  test("ten changes in 15 seconds give one send, with the latest state", async () => {
    await joined();
    for (let count = 0; count < 10; count++) {
      course.tick();
      await clock.advance(SECOND);
    }
    expect(relay.sent).toHaveLength(1);
    await clock.advance(20 * SECOND);
    expect(relay.sent).toHaveLength(2);
    expect((await relay.state()).progress?.boxes.ticked).toBe(10);
  });

  test("nothing is sent when nothing changes", async () => {
    await joined();
    page.use();
    await clock.advance(HOUR);
    expect(relay.sent).toHaveLength(1);
  });

  test("help and messages go at once", async () => {
    const participant = await joined();
    await participant.askHelp();
    await settle();
    expect(relay.sent).toHaveLength(2);
    await participant.send("It fails");
    await settle();
    expect(relay.sent).toHaveLength(3);
    const { help, messages } = await relay.state();
    expect(help).toMatchObject({ openedAt: clock.now(), place: { title: "Setup" } });
    expect(messages).toEqual([{ id: expect.any(String), text: "It fails", sentAt: clock.now(), place: page.place() }]);
  });

  test("help with a text also sends the message", async () => {
    const participant = await joined();
    await participant.askHelp("It fails");
    await settle();
    expect(relay.sent).toHaveLength(2);
    expect(await relay.state()).toMatchObject({ help: { id: expect.any(String) }, messages: [{ text: "It fails" }] });
  });

  test("a new name, a cancelled request and a deleted message go at once", async () => {
    const participant = await joined();
    await participant.askHelp("It fails");
    await participant.rename("Grace");
    await participant.cancelHelp();
    await participant.deleteMessage(participant.view.messages[0]!.id);
    await settle();
    expect(await relay.state()).toMatchObject({ name: "Grace", help: null, messages: [] });
  });

  test("a failed send is tried again with the current state, after growing delays", async () => {
    const participant = await joined();
    relay.failures.set("putState", "offline");
    await participant.askHelp();
    await settle();
    expect(participant.view.status).toBe("offline");
    course.tick();
    const tries: number[] = [];
    for (const delay of [2, 4, 8, 16, 60, 60]) {
      await clock.advance(delay * SECOND - 1);
      tries.push(relay.sent.length);
      await clock.advance(1);
      tries.push(relay.sent.length);
    }
    expect(tries).toEqual([2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8]);
    relay.failures.clear();
    await clock.advance(60 * SECOND);
    expect(participant.view.status).toBe("sharing");
    expect(await relay.state()).toMatchObject({ help: { id: expect.any(String) }, progress: { boxes: { ticked: 1 } } });
  });

  test("a help request does not wait for the next try", async () => {
    const participant = await joined();
    relay.failures.set("putState", "offline");
    await participant.rename("Grace");
    await clock.advance(20 * SECOND);
    relay.failures.clear();
    await participant.askHelp();
    await settle();
    expect(participant.view.status).toBe("sharing");
    expect((await relay.state()).help).not.toBeNull();
  });

  test("a state that was not sent goes from the next page", async () => {
    const participant = await joined();
    relay.failures.set("putState", "offline");
    await participant.askHelp();
    await settle();
    relay.failures.clear();
    await open();
    expect((await relay.state()).help).not.toBeNull();
  });

  test("an old sequence number leads to one new send with a higher one", async () => {
    const participant = await joined();
    const row = [...relay.rows.values()][0]!;
    row.envelope = { ...row.envelope, seq: 2 };
    await participant.askHelp();
    await settle();
    expect(relay.sent.map(({ seq }) => seq)).toEqual([1, 2, 3]);
    expect((await relay.state()).help).not.toBeNull();
  });

  test("a long title of the own page is shortened, and the progress is not lost", async () => {
    await joined();
    const module = { title: "m".repeat(LIMITS.title + 1), opened: 1, total: 2 };
    provide({ read: () => ({ modules: [module], boxes: { ticked: 0, total: 0 } }), subscribe: () => {} });
    await clock.advance(20 * SECOND);
    expect((await relay.state()).progress!.modules).toEqual([{ ...module, title: "m".repeat(LIMITS.title) }]);
  });

  test("a provider that fails, or gives a wrong value, does not stop help", async () => {
    const participant = await joined();
    provide({ read: () => ({ modules: "none" }) as never, subscribe: () => {} });
    await participant.askHelp();
    await clock.advance(20 * SECOND);
    expect(await relay.state()).toMatchObject({ progress: null, help: { id: expect.any(String) } });
  });
});

describe("messages", () => {
  test("a message above the limits is refused, and nothing is kept", async () => {
    const participant = await joined();
    await expect(participant.send(" ")).rejects.toThrow(RangeError);
    await expect(participant.send("a".repeat(LIMITS.message + 1))).rejects.toThrow(RangeError);
    expect(participant.view.messages).toEqual([]);
    for (let count = 0; count < LIMITS.messages; count++) await participant.send("a");
    await expect(participant.send("one more")).rejects.toThrow(RangeError);
    expect(participant.view.messages).toHaveLength(LIMITS.messages);
  });

  test("a message that makes the state too large is refused, and nothing is kept", async () => {
    const participant = await joined();
    // Each character is 3 bytes in UTF-8, so 11 of them exceed 64 KiB.
    const text = "€".repeat(LIMITS.message);
    for (let count = 0; count < 10; count++) await participant.send(text);
    const refused = participant.send(text);
    await expect(refused).rejects.toBeInstanceOf(SealError);
    await expect(refused).rejects.toMatchObject({ reason: "too-large" });
    await settle();
    expect(participant.view.messages).toHaveLength(10);
    expect((await relay.state()).messages).toHaveLength(10);
  });

  test("progress that does not fit is left out, and the messages still go", async () => {
    const participant = await joined();
    // Each character is 3 bytes in UTF-8, so the modules and three messages exceed 64 KiB.
    const module = { title: "€".repeat(LIMITS.title), opened: 0, total: 1 };
    course.progress = { ...course.progress, modules: Array.from({ length: LIMITS.modules }, () => module) };
    course.tick();
    for (let count = 0; count < 3; count++) await participant.send("€".repeat(LIMITS.message));
    await clock.advance(20 * SECOND);
    const state = await relay.state();
    expect(state.progress).toBeNull();
    expect(state.messages).toHaveLength(3);
  });
});

describe("pause", () => {
  test("removes the place and the progress at once, and sends no more of them", async () => {
    const participant = await joined();
    await participant.setPaused(true);
    await settle();
    expect(participant.view.status).toBe("paused");
    expect(await relay.state()).toMatchObject({ paused: true, place: null, progress: null });
    page.use("Other");
    course.tick();
    await clock.advance(HOUR);
    expect(relay.sent).toHaveLength(2);
  });

  test("help carries its own place", async () => {
    const participant = await joined();
    await participant.setPaused(true);
    page.use("Other");
    await participant.askHelp();
    await settle();
    expect(await relay.state()).toMatchObject({ place: null, progress: null, help: { place: { title: "Other" } } });
  });

  test("ends with the current place and progress", async () => {
    const participant = await joined();
    await participant.setPaused(true);
    page.use("Other");
    course.tick();
    await participant.setPaused(false);
    await settle();
    expect(await relay.state()).toMatchObject({
      paused: false,
      place: { title: "Other" },
      progress: { boxes: { ticked: 1 } },
    });
  });
});

describe("answers", () => {
  const helpId = async () => (await relay.state()).help!.id;

  test("are asked for every 15 seconds at first, only while something waits and the tab is visible", async () => {
    const participant = await joined();
    await clock.advance(HOUR);
    expect(relay.count("answer")).toBe(0);
    await participant.askHelp();
    await clock.advance(45 * SECOND);
    expect(relay.count("answer")).toBe(3);
    page.show(false);
    await clock.advance(HOUR);
    expect(relay.count("answer")).toBe(3);
    page.show(true);
    await settle();
    expect(relay.count("answer")).toBe(4);
    await participant.cancelHelp();
    await clock.advance(HOUR);
    expect(relay.count("answer")).toBe(4);
  });

  test("are asked for once a minute after two minutes, until something new waits", async () => {
    const participant = await joined();
    await participant.askHelp();
    await clock.advance(120 * SECOND);
    expect(relay.count("answer")).toBe(8);
    await clock.advance(60 * SECOND - 1);
    expect(relay.count("answer")).toBe(8);
    await clock.advance(1);
    expect(relay.count("answer")).toBe(9);
    await participant.send("It fails");
    await clock.advance(15 * SECOND);
    expect(relay.count("answer")).toBe(10);
  });

  test("are asked for at once, and once only, when a tab that waits for long becomes visible", async () => {
    const participant = await joined();
    await participant.askHelp();
    await clock.advance(10 * 60 * SECOND);
    page.show(false);
    await clock.advance(20 * SECOND);
    const before = relay.count("answer");
    page.show(true);
    await settle();
    expect(relay.count("answer")).toBe(before + 1);
    await clock.advance(59 * SECOND);
    expect(relay.count("answer")).toBe(before + 1);
  });

  test("a participant who waits and changes something all the time makes 240 requests an hour at most", async () => {
    const participant = await joined();
    await participant.askHelp();
    await clock.advance(120 * SECOND);
    course.tick();
    await settle();
    const before = relay.calls.length;
    for (let time = 0; time < HOUR; time += 5 * SECOND) {
      course.tick();
      await clock.advance(5 * SECOND);
    }
    expect(relay.calls.length - before).toBeLessThanOrEqual(BUSY_PARTICIPANT_PER_HOUR);
  });

  test("a full session that waits for 8 hours uses half of the free daily requests of Cloudflare", async () => {
    const participant = await joined();
    await participant.askHelp("It fails");
    await clock.advance(8 * HOUR);
    expect(relay.calls.length * LIMITS.participants).toBeLessThanOrEqual(FULL_SESSION_WAITING_8_HOURS);
  });

  test("a message waits until it is seen", async () => {
    const participant = await joined();
    await participant.send("It fails");
    await settle();
    expect(participant.view.messages).toMatchObject([{ seen: false }]);
    await relay.reply({ messagesSeen: [participant.view.messages[0]!.id] });
    await clock.advance(15 * SECOND);
    expect(participant.view.messages).toMatchObject([{ seen: true }]);
    await clock.advance(HOUR);
    expect(relay.count("answer")).toBe(1);
  });

  test("a seen request stays open", async () => {
    const participant = await joined();
    await participant.askHelp();
    await settle();
    expect(participant.view.help).toBe("waiting");
    await relay.reply({ helpId: await helpId(), helpStatus: "seen" });
    await clock.advance(15 * SECOND);
    expect(participant.view.help).toBe("seen");
    expect((await relay.state()).help).not.toBeNull();
  });

  test("done closes the open request, and sends the new state", async () => {
    const participant = await joined();
    await participant.askHelp();
    await settle();
    await relay.reply({ helpId: await helpId(), helpStatus: "done" });
    await clock.advance(15 * SECOND);
    expect(participant.view.help).toBe("none");
    expect((await relay.state()).help).toBeNull();
  });

  test("done for an earlier request changes nothing", async () => {
    const participant = await joined();
    await participant.askHelp();
    await settle();
    const first = await helpId();
    await participant.cancelHelp();
    await participant.askHelp();
    await settle();
    await relay.reply({ helpId: first, helpStatus: "done" });
    await clock.advance(15 * SECOND);
    expect(participant.view.help).toBe("waiting");
    expect((await relay.state()).help).not.toBeNull();
  });

  test("an answer that does not open, or is older than the last one, changes nothing", async () => {
    const participant = await joined();
    await participant.askHelp();
    await settle();
    const id = await helpId();
    const row = [...relay.rows.values()][0]!;
    const old = await relay.reply({ helpId: id, helpStatus: "done", time: clock.now() - 1 });
    await relay.reply({ helpId: id, helpStatus: "seen" });
    await clock.advance(15 * SECOND);
    expect(participant.view.help).toBe("seen");
    row.answer = old;
    await clock.advance(15 * SECOND);
    expect(participant.view.help).toBe("seen");
    row.answer = { ...(await relay.reply({ helpId: id, helpStatus: "done" })), seq: clock.now() + 1 };
    await clock.advance(15 * SECOND);
    expect(participant.view.help).toBe("seen");
  });
});

describe("the end", () => {
  /** Only the reason stays in the browser. */
  const kept = () => [...browser.records.values()];

  test.each([
    ["not-found", "over"],
    ["blocked", "removed"],
  ] as const)("%s deletes the keys, the name and the messages", async (code, status) => {
    const participant = await joined();
    relay.failures.set("*", code);
    await participant.send("It fails");
    await settle();
    expect(participant.view).toEqual({
      status,
      joined: false,
      paused: false,
      name: "",
      help: "none",
      messages: [],
      expiresAt: null,
      region: null,
      joining: false,
      lastChange: 0,
      tag: "",
    });
    expect(kept()).toEqual([{ phase: status }]);
    relay.calls.length = 0;
    expect((await open()).view.status).toBe(status);
    await clock.advance(HOUR);
    expect(relay.calls).toEqual([]);
  });

  test("a relay that cannot be reached deletes nothing", async () => {
    const participant = await joined();
    await participant.send("It fails");
    relay.failures.set("*", "offline");
    await clock.advance(HOUR);
    // Past the expiry, as after a computer that slept. Each minute in between only repeats the same retry, with a real encryption.
    clock.time += 100 * HOUR;
    relay.calls.length = 0;
    await clock.advance(5 * 60 * SECOND);
    expect(relay.count("putState")).toBeGreaterThan(0);
    expect(participant.view).toMatchObject({ status: "offline", name: "Ada", messages: [{ text: "It fails" }] });
    expect(kept()).toMatchObject([{ phase: "joined", person: { id: expect.any(String) } }]);
  });

  test("after the expiry on this clock, the relay decides", async () => {
    const participant = await joined();
    // The clock of this browser is ahead, so the session still lives.
    await clock.advance(72 * HOUR);
    expect(relay.count("answer")).toBeGreaterThan(0);
    expect(participant.view).toMatchObject({ status: "sharing", name: "Ada" });
    relay.failures.set("*", "not-found");
    await clock.advance(60 * SECOND);
    expect(participant.view.status).toBe("over");
  });

  test("leaving deletes on the relay first, then here", async () => {
    const participant = await joined();
    let atRemoval: unknown[] = [];
    const { delete: remove } = relay.rows;
    relay.rows.delete = function (id) {
      atRemoval = kept();
      return remove.call(this, id);
    };
    await participant.leave();
    expect(atRemoval).toHaveLength(1);
    expect(relay.rows.size).toBe(0);
    expect(kept()).toEqual([]);
    expect(participant.view.status).toBe("none");
    page.use("Other");
    course.tick();
    await clock.advance(HOUR);
    expect(relay.sent).toHaveLength(1);
  });

  test("leaving that fails says so, and can be tried again", async () => {
    const participant = await joined();
    relay.failures.set("removeParticipant", "offline");
    await expect(participant.leave()).rejects.toMatchObject({ code: "offline" });
    expect(participant.view).toMatchObject({ status: "sharing", name: "Ada" });
    relay.failures.clear();
    await participant.leave();
    expect(relay.rows.size).toBe(0);
  });

  test("a send on its way does not bring back a person who left", async () => {
    const participant = await joined();
    const release = hold();
    await participant.askHelp();
    await settle();
    const left = participant.leave();
    await settle();
    release();
    await left;
    await settle();
    expect(relay.rows.size).toBe(0);
  });

  test("a send of another tab does not bring back a person who left", async () => {
    await joined();
    // This tab has not heard of the change yet, so it does not wait for the send.
    const deaf = { ...browser.tab(), watch: () => () => {} };
    const first = await startParticipant({ link: null, store: deaf, relay: relay.client, page, clock });
    const second = await open(null, new FakePage());
    const release = hold();
    await second.askHelp();
    await settle();
    await first.leave();
    release();
    await settle();
    expect(relay.rows.size).toBe(0);
    expect(second.view.status).toBe("none");
  });
});

describe("leaving while other work runs", () => {
  /** Another tab, which has not heard yet of the last changes. */
  const deafTab = (client: RelayClient, link: Link = null) => {
    const store = { ...browser.tab(), watch: () => () => {} };
    return startParticipant({ link, store, relay: client, page: new FakePage(), clock });
  };

  test("a refused send is not tried again once another tab leaves", async () => {
    const sender = await joined();
    const row = [...relay.rows.values()][0]!;
    row.envelope = { ...row.envelope, seq: 2 };
    const leaver = await deafTab({ ...relay.client, removeParticipant: () => new Promise(() => {}) });
    const release = hold();
    await sender.askHelp();
    await settle();
    void leaver.leave();
    await settle();
    release();
    await settle();
    expect(relay.sent).toHaveLength(2);
  });

  test("a row that a late send brought back is removed, even after a failure", async () => {
    const sender = await joined();
    const leaver = await deafTab(relay.client);
    const release = hold();
    await sender.askHelp();
    await settle();
    await leaver.leave();
    relay.failures.set("removeParticipant", "offline");
    release();
    await settle();
    expect(relay.rows.size).toBe(1);
    relay.failures.clear();
    await open();
    await clock.advance(60 * SECOND);
    expect(relay.rows.size).toBe(0);
    expect([...browser.records.values()].flat()).toEqual([]);
  });

  test("a row that a closed tab brought back is removed", async () => {
    const { client } = relay;
    await (await deafTab(client, joinLink())).join("Ada");
    const closing = await deafTab({
      ...client,
      putState: async (...sent) => {
        await client.putState(...sent);
        return new Promise(() => {});
      },
    });
    const leaver = await deafTab(client);
    const release = hold();
    await closing.askHelp();
    await settle();
    await leaver.leave();
    release();
    await settle();
    expect(relay.rows.size).toBe(1);
    await clock.advance(60 * SECOND);
    expect(relay.rows.size).toBe(0);
  });

  test("the next page finishes a departure that a page change stopped", async () => {
    await joined();
    const closing = await deafTab({ ...relay.client, removeParticipant: () => new Promise(() => {}) });
    void closing.leave();
    await settle();
    const participant = await open();
    expect(participant.view.status).toBe("none");
    expect(relay.rows.size).toBe(0);
    page.use("Other");
    await clock.advance(HOUR);
    expect(relay.sent).toHaveLength(1);
  });
});

describe("a browser that misbehaves", () => {
  test("a store that starts to refuse changes does not cause a loop", async () => {
    const store = browser.tab();
    const participant = await startParticipant({ link: joinLink(), store, relay: relay.client, page, clock });
    await participant.join("Ada");
    let refused = 0;
    const { update } = store;
    let accepted = 1;
    store.update = (key, change) => {
      if (accepted-- > 0) return update(key, change);
      if (++refused > 50) return new Promise(() => {});
      return Promise.reject(new Error("refused"));
    };
    await participant.askHelp();
    await clock.advance(SECOND);
    expect(refused).toBe(1);
  });

  test("a clock that is set back stops neither the answers nor the sends", async () => {
    const participant = await joined();
    await participant.askHelp();
    await settle();
    clock.time -= HOUR;
    page.use("Other");
    page.show(true);
    await clock.advance(SECOND);
    expect(relay.count("answer")).toBe(1);
    expect((await relay.state()).place?.title).toBe("Other");
  });

  test("a clock that is set back after the tab became visible does not bring back the quick pace", async () => {
    const participant = await joined();
    await participant.askHelp();
    await clock.advance(10 * 60 * SECOND);
    page.show(true);
    await settle();
    clock.time -= HOUR;
    await participant.rename("Grace");
    await settle();
    const before = relay.count("answer");
    await clock.advance(10 * 60 * SECOND);
    expect(relay.count("answer")).toBe(before + 10);
  });
});

describe("two tabs", () => {
  test("progress made by the click that brings the person here counts", async () => {
    await joined();
    const other = new FakePage();
    await open(null, other);
    await clock.advance(20 * SECOND);
    // The provider handles the click in the same task.
    page.use();
    course.tick();
    await clock.advance(20 * SECOND);
    expect((await relay.state()).progress?.boxes.ticked).toBe(1);
  });

  test("are one participant, and the tab used last gives the place", async () => {
    await joined();
    const other = new FakePage();
    other.title = "Second";
    const second = await open(null, other);
    expect(second.view).toMatchObject({ status: "sharing", name: "Ada" });
    await clock.advance(20 * SECOND);
    expect((await relay.state()).place?.title).toBe("Second");
    page.use();
    await clock.advance(20 * SECOND);
    expect((await relay.state()).place?.title).toBe("Setup");
    // Both tabs hear of a tick, and only the one used last reports it.
    course.tick();
    await clock.advance(20 * SECOND);
    expect(await relay.state()).toMatchObject({ place: { title: "Setup" }, progress: { boxes: { ticked: 1 } } });
    expect(relay.rows.size).toBe(1);
  });

  test("a tab opened in the background does not take the place", async () => {
    await joined();
    const hidden = new FakePage();
    hidden.title = "Hidden";
    hidden.shown = false;
    await open(null, hidden);
    await clock.advance(20 * SECOND);
    expect((await relay.state()).place?.title).toBe("Setup");
  });

  test("show the same messages, and a change is sent once", async () => {
    const first = await joined();
    const second = await open(null, new FakePage());
    await clock.advance(20 * SECOND);
    const before = relay.sent.length;
    await first.send("It fails");
    await clock.advance(10 * SECOND);
    expect(second.view.messages).toMatchObject([{ text: "It fails" }]);
    expect(relay.sent).toHaveLength(before + 1);
  });

  test("a tab sends what a closed tab could not", async () => {
    await joined();
    const closing = new FakePage();
    const second = await startParticipant({
      link: null,
      store: browser.tab(),
      // The requests of a tab that closes never arrive.
      relay: { ...relay.client, putState: () => new Promise(() => {}) },
      page: closing,
      clock,
    });
    await second.askHelp();
    await clock.advance(20 * SECOND);
    expect((await relay.state()).help).not.toBeNull();
  });
});

test("listeners hear each new view, until they stop", async () => {
  const participant = await joined();
  const heard: string[] = [];
  const stop = participant.onChange(({ help }) => heard.push(help));
  await participant.askHelp();
  await settle();
  expect(heard).toEqual(["waiting"]);
  stop();
  await participant.cancelHelp();
  expect(heard).toEqual(["waiting"]);
});
