import { beforeEach, describe, expect, test } from "vitest";
import type { CheckinConfig } from "../../src/browser/config";
import type { Link } from "../../src/browser/link";
import { startTrainer, type Trainer } from "../../src/browser/trainer";
import { hashToken, newIdentity, seal, sharedKey, trainerToken } from "../../src/shared/crypto";
import { LIMITS } from "../../src/shared/protocol";
import {
  FakeBrowser,
  FakeClock,
  FakePerson,
  OWNER_SECRET,
  settle,
  TrainerRelay,
  together,
} from "./fakes";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const PAGE = "https://course.example/intro/trainer/index.html";
const config: CheckinConfig = {
  relay: "https://relay.example",
  root: "../",
  expiresAfter: 72,
  privacy: { controller: "Ada", contact: "ada@course.example", legalBasis: "consent" },
  text: {},
};

let clock: FakeClock;
let relay: TrainerRelay;
let browser: FakeBrowser;

beforeEach(() => {
  clock = new FakeClock();
  relay = new TrainerRelay(clock);
  browser = new FakeBrowser();
});

/** Opens the trainer page in a tab. */
async function open(link: Link = null, a: { from?: FakeBrowser; clock?: FakeClock; config?: CheckinConfig; pageUrl?: string; openingPage?: URL } = {}) {
  const trainer = await startTrainer({
    config: a.config ?? config,
    link,
    store: (a.from ?? browser).tab(),
    relay: relay.client,
    clock: a.clock ?? clock,
    pageUrl: new URL(a.pageUrl ?? PAGE),
    openingPage: a.openingPage ?? null,
  });
  await settle();
  return trainer;
}

async function started(keep = false) {
  const trainer = await open();
  const links = await trainer.start(OWNER_SECRET, keep);
  await settle();
  return { trainer, ...links };
}

function linkOf(trainerLink: string): NonNullable<Link> & { kind: "trainer" } {
  const [, sessionId, scalar] = /#checkin-trainer=(.{22})\.(.{43})$/.exec(trainerLink)!;
  return { kind: "trainer", sessionId: sessionId!, scalar: scalar! };
}

const names = (trainer: Trainer) => trainer.view.people.map(({ name }) => name).sort();
const personOf = (trainer: Trainer, { id }: { id: string }) => trainer.view.people.find((one) => one.id === id)!;

/** Puts a state that cannot be read in the place of the one that the relay holds. */
function spoil({ id }: FakePerson) {
  const row = relay.rows.get(id)!;
  relay.rows.set(id, { ...row, envelope: { ...row.envelope, seq: row.envelope.seq + 1, nonce: "AAAAAAAAAAAAAAAA" } });
}

/** Whether the browser still holds a key. */
const holdsKey = () => [...browser.records.values()].some((value) => privateKeys(value).length > 0);

function privateKeys(value: unknown): CryptoKey[] {
  if (value instanceof CryptoKey) return value.type === "private" ? [value] : [];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(privateKeys);
}

describe("starting", () => {
  test("without a session, the page contacts nothing", async () => {
    const trainer = await open();
    await clock.advance(HOUR);
    expect(trainer.view).toEqual({
      status: "none",
      people: [],
      unreadable: 0,
      unlisted: 0,
      joining: false,
      expiresAt: null,
      secretKept: false,
    });
    expect(relay.calls).toEqual([]);
  });

  test("gives both links and goes live", async () => {
    const { trainer, joinLink, trainerLink } = await started();
    expect(joinLink).toBe(`https://course.example/intro/#checkin=${relay.sessionId}`);
    expect(trainer.joinLink()).toBe(joinLink);
    expect(trainerLink).toMatch(new RegExp(`^${PAGE}#checkin-trainer=${relay.sessionId}\\.[\\w-]{43}$`));
    expect(trainer.view).toMatchObject({ status: "live", joining: true, expiresAt: clock.now() + 72 * HOUR });
  });

  test("outside a project, the join link is the address of the page of the trainer", async () => {
    const pageUrl = `${PAGE}?from=mail#start`;
    const trainer = await open(null, { config: { ...config, root: "./", standalone: true }, pageUrl });
    const { joinLink } = await trainer.start(OWNER_SECRET);
    expect(joinLink).toBe(`${PAGE}#checkin=${relay.sessionId}`);
  });

  test("with an opening page, both links go through it and name the page that they open", async () => {
    const openingPage = new URL("https://course.example/intro/site_libs/checkin-open.html");
    const trainer = await open(null, { openingPage, pageUrl: `${PAGE}?from=mail#start` });
    const { joinLink, trainerLink } = await trainer.start(OWNER_SECRET);
    expect(joinLink).toBe(`${openingPage}#checkin=${relay.sessionId}&page=/intro/`);
    const start = `${openingPage}#checkin-trainer=${relay.sessionId}.`;
    expect(trainerLink.slice(0, start.length)).toBe(start);
    expect(trainerLink.slice(start.length + 43)).toBe(`&page=${new URL(PAGE).pathname}?from=mail`);
  });

  test("uses the duration of the site", async () => {
    const trainer = await open(null, { config: { ...config, expiresAfter: 5 } });
    await trainer.start(OWNER_SECRET);
    expect(trainer.view.expiresAt).toBe(clock.now() + 5 * HOUR);
  });

  test("sends the public key and a token hash, and neither the scalar nor the token", async () => {
    const { trainerLink } = await started();
    const { scalar, sessionId } = linkOf(trainerLink);
    const token = await trainerToken(scalar, sessionId);
    const request = relay.requests.find((text) => text.includes("createSession"))!;
    expect(request).toContain(relay.publicKey);
    expect(request).toContain(await hashToken(token));
    expect(request).not.toContain(token);
    expect(relay.requests.join()).not.toContain(scalar);
  });

  test("a wrong owner secret keeps no key and no secret", async () => {
    const trainer = await open();
    await expect(trainer.start("a-wrong-secret")).rejects.toMatchObject({ code: "unauthorised", key: "wrong-secret" });
    expect(browser.records.size).toBe(0);
    expect(trainer.view).toMatchObject({ status: "none", secretKept: false });
  });

  test("an owner secret is not kept unless the trainer asks for it", async () => {
    const { trainer } = await started();
    expect(trainer.view.secretKept).toBe(false);
    expect(JSON.stringify([...browser.records.values()])).not.toContain(OWNER_SECRET);
    const reloaded = await open();
    expect(reloaded.view).toMatchObject({ status: "live", secretKept: false });
    await reloaded.end();
    await expect(reloaded.start()).rejects.toThrow("owner secret");
    await reloaded.start(OWNER_SECRET);
    expect(reloaded.view.status).not.toBe("none");
  });

  test("a kept owner secret starts the next session of that browser", async () => {
    await started(true);
    const reloaded = await open();
    expect(reloaded.view).toMatchObject({ status: "live", secretKept: true });
    await reloaded.end();
    const next = await open();
    expect(next.view).toMatchObject({ status: "none", secretKept: true });
    await next.start();
    expect(next.view.status).not.toBe("none");
  });

  test("the end deletes the key and the token, and leaves only a kept secret", async () => {
    const { trainer } = await started(true);
    expect(holdsKey()).toBe(true);
    await trainer.end();
    expect([...browser.records.values()]).toEqual([OWNER_SECRET]);
  });

  test("a wrong owner secret is not kept", async () => {
    const trainer = await open();
    await expect(trainer.start("a-wrong-secret", true)).rejects.toMatchObject({ key: "wrong-secret" });
    expect(browser.records.size).toBe(0);
  });

  test("a kept secret that the relay refuses is forgotten", async () => {
    const { trainer } = await started(true);
    await trainer.end();
    relay.failures.set("createSession", "unauthorised");
    await expect(trainer.start()).rejects.toMatchObject({ code: "unauthorised" });
    expect(trainer.view.secretKept).toBe(false);
  });

  test("a kept secret stays when the relay cannot be reached", async () => {
    const { trainer } = await started(true);
    await trainer.end();
    relay.failures.set("createSession", "offline");
    await expect(trainer.start()).rejects.toMatchObject({ code: "offline" });
    expect(trainer.view.secretKept).toBe(true);
  });

  test("a forgotten secret must be typed again", async () => {
    const { trainer } = await started(true);
    await trainer.forgetSecret();
    expect(trainer.view.secretKept).toBe(false);
    expect(JSON.stringify([...browser.records.values()])).not.toContain(OWNER_SECRET);
    await trainer.end();
    await expect(trainer.start()).rejects.toThrow("owner secret");
  });

  test("the stored private key cannot be exported, and the scalar is stored nowhere", async () => {
    const { trainerLink } = await started();
    const keys = [...browser.records.values()].flatMap(privateKeys);
    expect(keys.map(({ extractable }) => extractable)).toEqual([false]);
    expect(JSON.stringify([...browser.records.values()])).not.toContain(linkOf(trainerLink).scalar);
  });

  test("asks the browser to keep the key", async () => {
    let asked = 0;
    const store = { ...browser.tab(), persist: async () => ++asked > 0 };
    const pageUrl = new URL(PAGE);
    const trainer = await startTrainer({ config, link: null, store, relay: relay.client, clock, pageUrl, openingPage: null });
    expect(asked).toBe(0);
    await trainer.start(OWNER_SECRET);
    expect(asked).toBe(1);
  });

  test("a second start does not replace the session", async () => {
    const { trainer } = await started();
    const { sessionId } = relay;
    await expect(trainer.start(OWNER_SECRET)).rejects.toThrow("End");
    expect(relay.sessions).toEqual([sessionId]);
    expect(trainer.joinLink()).toContain(sessionId);
  });
});

describe("the trainer link", () => {
  test("opens the same people and marks in a second browser", async () => {
    const { trainer, trainerLink } = await started();
    const [ada, bob] = [await FakePerson.join(relay, "Ada"), await FakePerson.join(relay, "Bob")];
    await ada.askHelp("help-a");
    await ada.say("m1", "m2");
    await bob.askHelp("help-b");
    await settle();
    await trainer.markSeen(ada.id);
    await trainer.markDone(bob.id);
    await trainer.markMessagesSeen(ada.id);
    await ada.say("m3");
    await settle();

    const second = await open(linkOf(trainerLink), { from: new FakeBrowser() });
    expect(names(second)).toEqual(["Ada", "Bob"]);
    expect(personOf(second, ada)).toMatchObject({ helpStatus: "seen", newMessages: ["m3"] });
    expect(personOf(second, bob)).toMatchObject({ helpStatus: "none", helpSince: null });
    expect(second.view.people).toEqual(trainer.view.people);
  });

  test("a scalar that does not match the session gives a clear error, and keeps nothing", async () => {
    const { trainerLink } = await started();
    const { sessionId } = linkOf(trainerLink);
    const otherRelay = new TrainerRelay(clock);
    const other = await startTrainer({
      config,
      link: null,
      store: new FakeBrowser().tab(),
      relay: otherRelay.client,
      clock,
      pageUrl: new URL(PAGE),
      openingPage: null,
    });
    const { scalar } = linkOf((await other.start(OWNER_SECRET)).trainerLink);
    const from = new FakeBrowser();
    await expect(open({ kind: "trainer", sessionId, scalar }, { from })).rejects.toThrow("trainer link");
    expect(from.records.size).toBe(0);
  });

  test("a public key that is not the one of the link is refused, also with its own scalar", async () => {
    const { trainerLink } = await started();
    const { sessionId } = linkOf(trainerLink);
    const other = new TrainerRelay(clock);
    const elsewhere = await startTrainer({
      config,
      link: null,
      store: new FakeBrowser().tab(),
      relay: other.client,
      clock,
      pageUrl: new URL(PAGE),
      openingPage: null,
    });
    const { scalar } = linkOf((await elsewhere.start(OWNER_SECRET)).trainerLink);
    relay.publicKey = other.publicKey;
    const from = new FakeBrowser();
    await expect(open({ kind: "trainer", sessionId, scalar }, { from })).rejects.toThrow("trainer link");
  });

  test("the link of a session that is over says so", async () => {
    const { trainer, trainerLink } = await started();
    await trainer.end();
    const from = new FakeBrowser();
    expect((await open(linkOf(trainerLink), { from })).view.status).toBe("over");
    expect(from.records.size).toBe(0);
  });

  test("does not replace another session that still runs, and replaces one that is over", async () => {
    const running = relay;
    const other = new TrainerRelay(clock);
    const both = together(other, running);
    const visit = (link: Link) =>
      startTrainer({ config, link, store: browser.tab(), relay: both, clock, pageUrl: new URL(PAGE), openingPage: null });
    const trainer = await visit(null);
    await trainer.start(OWNER_SECRET);
    await settle();
    relay = other;
    const link = linkOf((await (await open(null, { from: new FakeBrowser() })).start(OWNER_SECRET)).trainerLink);

    await expect(visit(link)).rejects.toThrow("another session");
    expect(holdsKey()).toBe(true);
    expect(trainer.view.status).toBe("live");
    running.over = true;
    expect((await visit(link)).joinLink()).toContain(other.sessionId);
  });
});

describe("the people", () => {
  test("a new state, a departure and the state of joining arrive on the socket", async () => {
    const { trainer } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    await settle();
    expect(names(trainer)).toEqual(["Ada"]);
    await ada.send({ name: "Ada L." });
    await settle();
    expect(names(trainer)).toEqual(["Ada L."]);
    relay.push({ type: "session", joining: false });
    relay.drop(ada.id);
    await settle();
    expect(trainer.view).toMatchObject({ people: [], joining: false });
  });

  test("a state with an older number is ignored", async () => {
    const { trainer } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    const old = await ada.send({ name: "Old" });
    await ada.send({ name: "New" });
    relay.store(old);
    await settle();
    expect(names(trainer)).toEqual(["New"]);
  });

  test("an older state is not shown after a reload either, and the trainer is told", async () => {
    await started();
    const ada = await FakePerson.join(relay, "Ada");
    const old = await ada.send({ name: "Old" });
    await ada.send({ name: "New" });
    await settle();
    expect(names(await open())).toEqual(["New"]);
    relay.rows.set(ada.id, old);
    const reloaded = await open();
    expect(reloaded.view).toMatchObject({ people: [], unreadable: 1 });
    await ada.send({ name: "Newest" });
    await settle();
    expect(reloaded.view.unreadable).toBe(0);
    expect(names(reloaded)).toEqual(["Newest"]);
  });

  test("one envelope that cannot be read hides nobody else", async () => {
    const { trainer } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    const bob = await FakePerson.join(relay, "Bob");
    spoil(bob);
    const reloaded = await open(null);
    expect(reloaded.view.unreadable).toBe(1);
    expect(names(reloaded)).toEqual(["Ada"]);
    expect(trainer.view.unreadable).toBe(0);
    await ada.send({ name: "Ada L." });
    await settle();
    expect(names(reloaded)).toEqual(["Ada L."]);
  });

  test("a state past a limit is counted as one that cannot be read, and adds nobody", async () => {
    const { trainer } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    await ada.askHelp("i".repeat(LIMITS.id + 1));
    await settle();
    expect(trainer.view).toMatchObject({ people: [{ name: "Ada", helpStatus: "none" }], unreadable: 1 });
    expect((await open(null)).view).toMatchObject({ people: [], unreadable: 1 });
  });

  test("the envelope of one person under the ID of another is not read", async () => {
    await started();
    const ada = await FakePerson.join(relay, "Ada");
    const bob = await FakePerson.join(relay, "Bob");
    relay.rows.set(bob.id, { ...relay.rows.get(ada.id)!, participantId: bob.id });
    expect((await open()).view).toMatchObject({ people: [{ name: "Ada" }], unreadable: 1 });
  });

  test("two people with one name have tags, and other people have none", async () => {
    const { trainer } = await started();
    const one = await FakePerson.join(relay, "Alice", { id: "A" });
    const two = await FakePerson.join(relay, " alice ", { id: "B" });
    const bob = await FakePerson.join(relay, "Bob");
    await settle();
    expect(personOf(trainer, one).tag).toBe(one.id.slice(0, 2));
    expect(personOf(trainer, two).tag).toBe(two.id.slice(0, 2));
    expect(personOf(trainer, bob).tag).toBeNull();
  });

  test("an invisible character does not hide a name that two people have", async () => {
    const { trainer } = await started();
    const one = await FakePerson.join(relay, "Alice", { id: "A" });
    const two = await FakePerson.join(relay, "Al\u200Bice\u202E", { id: "B" });
    await settle();
    expect(personOf(trainer, one).tag).toBe(one.id.slice(0, 2));
    expect(personOf(trainer, two).tag).toBe(two.id.slice(0, 2));
  });

  test("equal tags become longer", async () => {
    const { trainer } = await started();
    const one = await FakePerson.join(relay, "Alice");
    const start = one.id.slice(0, 2);
    const two = await FakePerson.join(relay, "Alice", { id: start });
    await settle();
    const tags = [one, two].map((person) => personOf(trainer, person).tag!);
    expect(tags[0]).not.toBe(tags[1]);
    for (const tag of tags) expect(tag.startsWith(start) && tag.length > 2).toBe(true);
  });

  test("a change during a load is not lost", async () => {
    const { trainer } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    const bob = await FakePerson.join(relay, "Bob");
    await settle();
    let release!: () => void;
    relay.gate = new Promise((resolve) => {
      release = resolve;
    });
    relay.push({ type: "ready", now: clock.now() });
    await settle();
    relay.drop(ada.id);
    await bob.send({ name: "Bob B." });
    await FakePerson.join(relay, "Cleo");
    release();
    await settle();
    expect(names(trainer)).toEqual(["Bob B.", "Cleo"]);
  });

  test("a person who left while the socket was closed is gone after the next load", async () => {
    const { trainer } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    await settle();
    relay.cut();
    relay.rows.delete(ada.id);
    await clock.advance(10 * SECOND);
    expect(trainer.view.people).toEqual([]);
  });
});

describe("the times", () => {
  test.each([5 * HOUR, -5 * HOUR])("a participant clock that is %d ms wrong gives the right times", async (ahead) => {
    const { trainer } = await started();
    const ada = await FakePerson.join(relay, "Ada", { ahead });
    const asked = clock.now();
    await ada.askHelp("help");
    await clock.advance(4 * MINUTE);
    await ada.send({ name: "Ada L." });
    await settle();
    expect(personOf(trainer, ada)).toMatchObject({ helpSince: asked, lastChange: asked + 4 * MINUTE });
  });

  test("a wrong clock of the trainer is corrected with the time of the relay", async () => {
    const { trainerLink } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    const wrong = new FakeClock();
    wrong.time = clock.time - 3 * HOUR;
    const second = await open(linkOf(trainerLink), { from: new FakeBrowser(), clock: wrong });
    expect(second.now()).toBe(clock.now());
    expect(personOf(second, ada).quiet).toBe(false);
    await wrong.advance(15 * MINUTE);
    expect(personOf(second, ada).quiet).toBe(true);
  });

  test("a person is quiet after 15 minutes without a change, and never while paused", async () => {
    const { trainer } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    const bob = await FakePerson.join(relay, "Bob");
    await bob.send({ paused: true });
    const heard: boolean[] = [];
    await settle();
    trainer.onChange(() => heard.push(personOf(trainer, ada).quiet));
    await clock.advance(15 * MINUTE - 1);
    expect(heard).toEqual([]);
    await clock.advance(1);
    expect(heard).toEqual([true]);
    expect(personOf(trainer, bob).quiet).toBe(false);
    await ada.send();
    await settle();
    expect(personOf(trainer, ada).quiet).toBe(false);
  });
});

describe("answers", () => {
  test("a request goes from waiting to seen, and the person reads it", async () => {
    const { trainer } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    await ada.askHelp("help");
    await settle();
    expect(personOf(trainer, ada).helpStatus).toBe("waiting");
    await trainer.markSeen(ada.id);
    expect(personOf(trainer, ada).helpStatus).toBe("seen");
    expect(await ada.answer()).toMatchObject({ helpId: "help", helpStatus: "seen" });
  });

  test("done hides the request at once, also when that person is away", async () => {
    const { trainer } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    await ada.askHelp("help");
    await settle();
    relay.cut();
    await settle();
    await trainer.markDone(ada.id);
    expect(personOf(trainer, ada)).toMatchObject({ helpStatus: "none", helpSince: null });
    expect(personOf(await open(), ada).helpStatus).toBe("none");
  });

  test("a new request after a done one is waiting", async () => {
    const { trainer } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    await ada.askHelp("first");
    await settle();
    await trainer.markDone(ada.id);
    await ada.askHelp("second");
    await settle();
    expect(personOf(trainer, ada).helpStatus).toBe("waiting");
  });

  test("two marks at the same time are both kept", async () => {
    const { trainer } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    await ada.askHelp("help");
    await ada.say("m1");
    await settle();
    await Promise.all([trainer.markSeen(ada.id), trainer.markMessagesSeen(ada.id)]);
    expect(await ada.answer()).toMatchObject({ helpStatus: "seen", messagesSeen: ["m1"] });
    expect(personOf(trainer, ada)).toMatchObject({ helpStatus: "seen", newMessages: [] });
  });

  test("all messages of all people are marked, and nobody without a new one gets an answer", async () => {
    const { trainer } = await started();
    const [ada, bob] = [await FakePerson.join(relay, "Ada"), await FakePerson.join(relay, "Bob")];
    const cleo = await FakePerson.join(relay, "Cleo");
    await ada.say("m1");
    await bob.say("m2", "m3");
    await settle();
    await trainer.markMessagesSeen();
    expect(trainer.view.people.flatMap(({ newMessages }) => newMessages)).toEqual([]);
    expect((await bob.answer())!.messagesSeen).toEqual(["m2", "m3"]);
    expect(await cleo.answer()).toBeNull();
  });

  test("a failed answer changes nothing", async () => {
    const { trainer } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    await ada.askHelp("help");
    await settle();
    relay.failures.set("putAnswer", "offline");
    await expect(trainer.markDone(ada.id)).rejects.toMatchObject({ code: "offline" });
    expect(personOf(trainer, ada).helpStatus).toBe("waiting");
    relay.failures.clear();
    await trainer.markDone(ada.id);
    expect(personOf(trainer, ada).helpStatus).toBe("none");
  });

  test("the mark of another browser is kept, although its answer had not arrived here", async () => {
    const { trainer, trainerLink } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    await ada.askHelp("help");
    await ada.say("m1");
    await settle();
    const ahead = new FakeClock();
    ahead.time = clock.time;
    const second = await open(linkOf(trainerLink), { from: new FakeBrowser(), clock: ahead });
    // This browser hears nothing more, and the answer of the other one is later than its own.
    relay.cut();
    await settle();
    await ahead.advance(5 * SECOND);
    await second.markMessagesSeen(ada.id);
    await trainer.markSeen(ada.id);
    expect(await ada.answer()).toMatchObject({ helpStatus: "seen", messagesSeen: ["m1"] });
  });

  test("without the socket, the mark that another browser made earlier is kept too", async () => {
    const { trainer, trainerLink } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    await ada.askHelp("help");
    await ada.say("m1");
    await settle();
    const second = await open(linkOf(trainerLink), { from: new FakeBrowser() });
    relay.cut();
    await settle();
    await second.markMessagesSeen(ada.id);
    await clock.advance(SECOND);
    await trainer.markSeen(ada.id);
    expect(await ada.answer()).toMatchObject({ helpStatus: "seen", messagesSeen: ["m1"] });
  });

  test("an answer that the relay sealed with its own key does not undo a mark", async () => {
    const { trainer } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    await ada.say("m1");
    await settle();
    await trainer.markMessagesSeen(ada.id);
    await settle();
    expect(personOf(trainer, ada).newMessages).toEqual([]);

    const { sessionId, publicKey } = relay;
    const direction = "to-participant";
    const { keys, publicKey: ownKey } = await newIdentity(false);
    const time = clock.now() + MINUTE;
    const answer = await seal(await sharedKey(keys.privateKey, publicKey, sessionId, direction), {
      sessionId,
      participantId: ada.id,
      publicKey,
      seq: time,
      direction,
      content: { helpId: null, helpStatus: null, messagesSeen: [], time },
    });
    const row = relay.rows.get(ada.id)!;
    relay.store({ ...row, envelope: { ...row.envelope, publicKey: ownKey }, answer });
    await settle();
    expect(personOf(trainer, ada).newMessages).toEqual([]);
  });

  test("an answer to a person who has left removes that person from the list", async () => {
    const { trainer } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    await ada.askHelp("help");
    await settle();
    relay.cut();
    await settle();
    relay.rows.delete(ada.id);
    await trainer.markSeen(ada.id);
    expect(trainer.view.people).toEqual([]);
  });
});

describe("the trainer's other rights", () => {
  test("a removed person is gone and blocked", async () => {
    const { trainer } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    await FakePerson.join(relay, "Bob");
    await settle();
    relay.cut();
    await trainer.remove(ada.id);
    expect(names(trainer)).toEqual(["Bob"]);
    expect([...relay.blocked]).toEqual([ada.id]);
  });

  async function unlisted(...names: string[]) {
    await started();
    const people: FakePerson[] = [];
    for (const name of names) people.push(await FakePerson.join(relay, name));
    for (const person of people) spoil(person);
    return people;
  }

  test("removes and blocks everyone who is not in the list, and tells how many", async () => {
    const [one, two] = await unlisted("One", "Two");
    await FakePerson.join(relay, "Ada");
    const trainer = await open();
    expect(trainer.view).toMatchObject({ unreadable: 2, unlisted: 2 });
    relay.cut();
    expect(await trainer.removeUnlisted()).toEqual({ removed: 2 });
    expect(trainer.view).toMatchObject({ unreadable: 0, unlisted: 0 });
    expect(names(trainer)).toEqual(["Ada"]);
    expect([...relay.blocked].sort()).toEqual([one!.id, two!.id].sort());
  });

  test("changes the view once for the whole removal", async () => {
    await unlisted("One", "Two", "Three");
    const trainer = await open();
    const seen: number[] = [];
    trainer.onChange((view) => seen.push(view.unlisted));
    await trainer.removeUnlisted();
    await settle();
    expect(seen).toEqual([0]);
  });

  test("keeps those that the relay did not remove, and counts them", async () => {
    const [one, two] = await unlisted("One", "Two");
    const trainer = await open();
    relay.stuck.add(two!.id);
    const seen: number[] = [];
    trainer.onChange((view) => seen.push(view.unlisted));
    expect(await trainer.removeUnlisted()).toMatchObject({ removed: 1, failure: { code: "offline" } });
    await settle();
    expect(seen).toEqual([1]);
    expect([...relay.blocked]).toEqual([one!.id]);
  });

  test("keeps a person who is in the list, although the latest state cannot be read", async () => {
    const { trainer } = await started();
    const ada = await FakePerson.join(relay, "Ada");
    await settle();
    spoil(ada);
    relay.cut();
    await settle();
    clock.advance(10 * SECOND);
    await settle();
    expect(trainer.view).toMatchObject({ unreadable: 1, unlisted: 0, people: [{ name: "Ada" }] });
    expect(await trainer.removeUnlisted()).toEqual({ removed: 0 });
    expect(names(trainer)).toEqual(["Ada"]);
    expect([...relay.blocked]).toEqual([]);
  });

  test("tells how many the relay did not remove", async () => {
    await unlisted("One");
    const trainer = await open();
    relay.failures.set("removeParticipant", "offline");
    expect(await trainer.removeUnlisted()).toMatchObject({ removed: 0, failure: { code: "offline" } });
    expect(trainer.view.unlisted).toBe(1);
  });

  test("joining closes and opens", async () => {
    const { trainer } = await started();
    relay.cut();
    await trainer.setJoining(false);
    expect(relay.joining).toBe(false);
    expect(trainer.view.joining).toBe(false);
    await trainer.setJoining(true);
    expect(trainer.view.joining).toBe(true);
  });
});

describe("the connection", () => {
  test("a closed socket starts a request every 10 seconds, and a working one stops it", async () => {
    const { trainer } = await started();
    relay.cut();
    await settle();
    expect(trainer.view.status).toBe("polling");
    const before = relay.count("states");
    await clock.advance(30 * SECOND);
    expect(relay.count("states")).toBe(before + 3);

    relay.socketWorks = true;
    await clock.advance(10 * SECOND);
    expect(trainer.view.status).toBe("live");
    const after = relay.count("states");
    await clock.advance(10 * MINUTE);
    expect(relay.count("states")).toBe(after);
    expect(relay.openSockets).toBe(1);
  });

  test("a relay that does not answer shows offline, and the people stay", async () => {
    const { trainer } = await started();
    await FakePerson.join(relay, "Ada");
    await settle();
    relay.failures.set("*", "offline");
    relay.cut();
    await clock.advance(10 * SECOND);
    expect(trainer.view).toMatchObject({ status: "offline", people: [{ name: "Ada" }] });
    relay.failures.clear();
    await clock.advance(10 * SECOND);
    expect(trainer.view.status).toBe("polling");
  });

  test("a page opened offline keeps the key and tries again", async () => {
    await started();
    relay.failures.set("*", "offline");
    relay.cut();
    const trainer = await open();
    expect(trainer.view.status).toBe("offline");
    relay.failures.clear();
    relay.socketWorks = true;
    await clock.advance(10 * SECOND);
    expect(trainer.view.status).toBe("live");
  });
});

describe("the end", () => {
  test("deletes on the relay, then the keys, and stops", async () => {
    const { trainer } = await started();
    await FakePerson.join(relay, "Ada");
    await settle();
    await trainer.end();
    expect(relay.over).toBe(true);
    expect(holdsKey()).toBe(false);
    expect(trainer.view).toMatchObject({ status: "over", people: [], expiresAt: null });
    const calls = relay.calls.length;
    await clock.advance(HOUR);
    expect(relay.calls.length).toBe(calls);
    expect(relay.openSockets).toBe(0);
    expect((await open()).view.status).toBe("none");
  });

  test("keeps the keys if the relay fails, and says that nothing was deleted yet", async () => {
    const { trainer } = await started();
    relay.failures.set("endSession", "offline");
    await expect(trainer.end()).rejects.toThrow("nothing was deleted yet");
    expect(holdsKey()).toBe(true);
    expect(trainer.view.status).toBe("live");
    relay.failures.clear();
    await trainer.end();
    expect(trainer.view.status).toBe("over");
  });

  test("a session that the relay no longer has ends without an error", async () => {
    const { trainer } = await started();
    relay.over = true;
    await trainer.end();
    expect(holdsKey()).toBe(false);
    expect(trainer.view.status).toBe("over");
  });

  test("at the expiry, the keys are deleted", async () => {
    const { trainer } = await started();
    await clock.advance(72 * HOUR - 1);
    expect(holdsKey()).toBe(true);
    await clock.advance(1);
    expect(holdsKey()).toBe(false);
    expect(trainer.view.status).toBe("over");
  });

  test("at the expiry, an answer that is not from the relay deletes nothing", async () => {
    const { trainer } = await started();
    relay.failures.set("*", "offline");
    await clock.advance(72 * HOUR);
    expect(holdsKey()).toBe(true);
    expect(trainer.view.status).toBe("offline");
    relay.failures.clear();
    await clock.advance(MINUTE);
    expect(holdsKey()).toBe(false);
  });

  test.each(["unauthorised", "server-error", "version-mismatch", "offline"] as const)(
    "%s deletes nothing on a load",
    async (code) => {
      await started();
      relay.failures.set("*", code);
      relay.socketWorks = false;
      expect((await open()).view.status).toBe("offline");
      expect(holdsKey()).toBe(true);
    },
  );

  test("not-found on a load deletes the keys", async () => {
    await started();
    relay.over = true;
    expect((await open()).view.status).toBe("over");
    expect(holdsKey()).toBe(false);
  });

  test("a new session can start after the end", async () => {
    const { trainer } = await started();
    const first = relay.sessionId;
    await trainer.end();
    await trainer.start(OWNER_SECRET);
    await settle();
    expect(relay.sessionId).not.toBe(first);
    expect(trainer.view.status).toBe("live");
  });
});

describe("two tabs of one browser", () => {
  test("follow the start and the end of the other", async () => {
    const other = await open();
    const { trainer } = await started(true);
    await FakePerson.join(relay, "Ada");
    await settle();
    expect(other.view).toMatchObject({ status: "live", secretKept: true, people: [{ name: "Ada" }] });
    // The other tab learns it from the store alone.
    relay.cut();
    await trainer.end();
    await settle();
    expect(other.view).toMatchObject({ status: "over", people: [] });
  });
});

test("listeners hear each new view, until they stop", async () => {
  const { trainer } = await started();
  const heard: number[] = [];
  const stop = trainer.onChange(({ people }) => heard.push(people.length));
  await FakePerson.join(relay, "Ada");
  await settle();
  expect(heard).toEqual([1]);
  stop();
  await FakePerson.join(relay, "Bob");
  await settle();
  expect(heard).toEqual([1]);
});
