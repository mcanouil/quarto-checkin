import { describe, expect, test } from "vitest";
import {
  type Direction,
  exportPrivate,
  hashToken,
  idOf,
  importPrivate,
  newIdentity,
  newKeyPair,
  newToken,
  open,
  parseAnswer,
  parseProgress,
  parseState,
  seal,
  sharedKey,
  trainerToken,
} from "../../src/shared/crypto";
import type { Envelope } from "../../src/shared/protocol";
import vectors from "./vectors.json";

const unreadable = { name: "SealError", reason: "unreadable" };
const tooLarge = { name: "SealError", reason: "too-large" };

async function person() {
  const { keys, publicKey, id } = await newIdentity(true);
  return { key: keys.privateKey, publicKey, id };
}

type Person = Awaited<ReturnType<typeof person>>;

async function room() {
  const [trainer, ada, bob] = await Promise.all([person(), person(), person()]);
  return { trainer, ada, bob, sessionId: trainer.id };
}

async function sendState(from: Person, trainer: Person, content: unknown, seq = 1) {
  const direction = "to-trainer";
  const key = await sharedKey(from.key, trainer.publicKey, trainer.id, direction);
  return seal(key, {
    sessionId: trainer.id,
    participantId: from.id,
    publicKey: from.publicKey,
    seq,
    direction,
    content,
  });
}

async function readState(trainer: Person, envelope: Envelope, from = envelope.publicKey) {
  const direction = "to-trainer";
  const key = await sharedKey(trainer.key, from, trainer.id, direction);
  return open(key, { sessionId: trainer.id, participantId: envelope.participantId, direction, envelope });
}

async function sendAnswer(trainer: Person, to: Person, content: unknown) {
  const direction = "to-participant";
  const key = await sharedKey(trainer.key, to.publicKey, trainer.id, direction);
  return seal(key, {
    sessionId: trainer.id,
    participantId: to.id,
    publicKey: trainer.publicKey,
    seq: 5,
    direction,
    content,
  });
}

async function readAnswer(own: Person, trainer: Person, envelope: Envelope) {
  const direction = "to-participant";
  const key = await sharedKey(own.key, trainer.publicKey, trainer.id, direction);
  return open(key, { sessionId: trainer.id, participantId: envelope.participantId, direction, envelope });
}

/** Changes the first character, which always changes the first byte. */
function changed(text: string): string {
  return (text.startsWith("A") ? "B" : "A") + text.slice(1);
}

describe("sealing", () => {
  test("a state opens for the trainer", async () => {
    const { trainer, ada } = await room();
    const envelope = await sendState(ada, trainer, vectors.state.content);
    expect(await readState(trainer, envelope)).toEqual(vectors.state.content);
  });

  test("an answer opens for its participant", async () => {
    const { trainer, ada } = await room();
    const envelope = await sendAnswer(trainer, ada, vectors.answer.content);
    expect(await readAnswer(ada, trainer, envelope)).toEqual(vectors.answer.content);
  });

  test("a second participant opens neither", async () => {
    const { trainer, ada, bob } = await room();
    const answer = await sendAnswer(trainer, ada, "for Ada");
    await expect(readAnswer(bob, trainer, answer)).rejects.toMatchObject(unreadable);

    const state = await sendState(ada, trainer, "from Ada");
    const key = await sharedKey(bob.key, trainer.publicKey, trainer.id, "to-trainer");
    await expect(
      open(key, { sessionId: trainer.id, participantId: ada.id, direction: "to-trainer", envelope: state }),
    ).rejects.toMatchObject(unreadable);
  });

  test("a participant cannot post under the ID of another one", async () => {
    const { trainer, ada, bob } = await room();
    const forged = await sendState({ ...bob, id: ada.id }, trainer, "from Ada");
    await expect(readState(trainer, forged)).rejects.toMatchObject(unreadable);
  });

  test("an envelope of another participant than the expected one does not open", async () => {
    const { trainer, ada, bob } = await room();
    const envelope = await sendState(ada, trainer, "from Ada");
    const key = await sharedKey(trainer.key, ada.publicKey, trainer.id, "to-trainer");
    const read = (participantId: string) =>
      open(key, { sessionId: trainer.id, participantId, direction: "to-trainer", envelope });
    expect(await read(ada.id)).toBe("from Ada");
    await expect(read(bob.id)).rejects.toMatchObject(unreadable);
  });

  test("an answer from another key than the session's does not open", async () => {
    const { trainer, ada, bob } = await room();
    const forged = await sendAnswer({ ...bob, id: trainer.id }, ada, "done");
    const key = await sharedKey(ada.key, bob.publicKey, trainer.id, "to-participant");
    await expect(
      open(key, { sessionId: trainer.id, participantId: ada.id, direction: "to-participant", envelope: forged }),
    ).rejects.toMatchObject(unreadable);
  });

  describe("does not open after a change of", () => {
    async function sealed() {
      const { trainer, ada, bob } = await room();
      const envelope = await sendState(ada, trainer, "hello");
      // One key for every case, so that only the authenticated data differs.
      const key = await sharedKey(trainer.key, ada.publicKey, trainer.id, "to-trainer");
      const read = (
        change: Partial<Envelope>,
        sessionId = trainer.id,
        direction: Direction = "to-trainer",
      ) => {
        const changed = { ...envelope, ...change };
        return open(key, { sessionId, participantId: changed.participantId, direction, envelope: changed });
      };
      expect(await read({})).toBe("hello");
      return { envelope, read, bob };
    }

    test("the session ID", async () => {
      const { read, bob } = await sealed();
      await expect(read({}, bob.id)).rejects.toMatchObject(unreadable);
    });

    test("the participant ID", async () => {
      const { read, bob } = await sealed();
      await expect(read({ participantId: bob.id })).rejects.toMatchObject(unreadable);
    });

    test("the participant ID and its public key", async () => {
      const { read, bob } = await sealed();
      await expect(
        read({ participantId: bob.id, publicKey: bob.publicKey }),
      ).rejects.toMatchObject(unreadable);
    });

    test("the sequence number", async () => {
      const { read } = await sealed();
      await expect(read({ seq: 2 })).rejects.toMatchObject(unreadable);
    });

    test("the version", async () => {
      const { read } = await sealed();
      await expect(read({ version: 2 as 1 })).rejects.toMatchObject(unreadable);
    });

    test("the nonce", async () => {
      const { read, envelope } = await sealed();
      await expect(read({ nonce: changed(envelope.nonce) })).rejects.toMatchObject(unreadable);
    });

    test("one byte of the ciphertext", async () => {
      const { read, envelope } = await sealed();
      await expect(
        read({ ciphertext: changed(envelope.ciphertext) }),
      ).rejects.toMatchObject(unreadable);
    });

    test("the text encoding", async () => {
      const { read } = await sealed();
      await expect(read({ ciphertext: "not base64url!" })).rejects.toMatchObject(unreadable);
    });
  });

  test("the direction is authenticated, and changes the key", async () => {
    const { trainer, ada } = await room();
    const a = { sessionId: trainer.id, participantId: ada.id, seq: 1, content: "hello" };
    const toTrainer = await sharedKey(ada.key, trainer.publicKey, trainer.id, "to-trainer");
    const toAda = await sharedKey(ada.key, trainer.publicKey, trainer.id, "to-participant");

    // The public key of the trainer passes the check of the ID, so only the encryption can refuse.
    const envelope = await seal(toTrainer, {
      ...a,
      publicKey: trainer.publicKey,
      direction: "to-trainer",
    });
    const read = (key: CryptoKey) =>
      open(key, { sessionId: trainer.id, participantId: envelope.participantId, direction: "to-participant", envelope });
    await expect(read(toTrainer)).rejects.toMatchObject(unreadable);

    const right = await seal(toAda, {
      ...a,
      publicKey: trainer.publicKey,
      direction: "to-participant",
    });
    const answer = {
      sessionId: trainer.id,
      participantId: right.participantId,
      direction: "to-participant",
      envelope: right,
    } as const;
    expect(await open(toAda, answer)).toBe("hello");
    await expect(open(toTrainer, answer)).rejects.toMatchObject(unreadable);
  });

  test("the size of short contents does not show", async () => {
    const { trainer, ada } = await room();
    const short = await sendState(ada, trainer, "x".repeat(10));
    const long = await sendState(ada, trainer, "x".repeat(900));
    expect(short.ciphertext.length).toBe(long.ciphertext.length);
  });

  test("content fills the last bucket exactly, and one byte more is too large", async () => {
    const { trainer, ada } = await room();
    // 4 bytes for the length and 2 for the quotes of the JSON text.
    const largest = "x".repeat(65536 - 6);
    const envelope = await sendState(ada, trainer, largest);
    expect(await readState(trainer, envelope)).toBe(largest);
    await expect(sendState(ada, trainer, `${largest}x`)).rejects.toMatchObject(tooLarge);
  });

  test("each envelope has its own nonce", async () => {
    const { trainer, ada } = await room();
    const first = await sendState(ada, trainer, "same");
    const second = await sendState(ada, trainer, "same");
    expect(first.nonce).not.toBe(second.nonce);
    expect(first.ciphertext).not.toBe(second.ciphertext);
  });
});

describe("keys", () => {
  test("a pair is extractable only on request", async () => {
    expect((await newKeyPair(true)).privateKey.extractable).toBe(true);
    expect((await newKeyPair(false)).privateKey.extractable).toBe(false);
  });

  test("an imported key is not extractable and opens the same envelopes", async () => {
    const { trainer, ada } = await room();
    const key = await importPrivate(await exportPrivate(trainer.key), trainer.publicKey);
    expect(key.extractable).toBe(false);
    const envelope = await sendState(ada, trainer, "hello");
    expect(await readState({ ...trainer, key }, envelope)).toBe("hello");
  });

  test("a scalar that does not match the public key is refused", async () => {
    const { trainer, ada } = await room();
    await expect(
      importPrivate(await exportPrivate(ada.key), trainer.publicKey),
    ).rejects.toMatchObject(unreadable);
  });

  test.each(["", "AAAA", "not base64url!"])("the damaged scalar %j is refused", async (scalar) => {
    const { publicKey } = await person();
    await expect(importPrivate(scalar, publicKey)).rejects.toMatchObject(unreadable);
  });

  test("a damaged public key is refused", async () => {
    const { key, id } = await person();
    await expect(sharedKey(key, "AAAA", id, "to-trainer")).rejects.toMatchObject(unreadable);
  });

  test("tokens are 32 random bytes", () => {
    const token = newToken();
    expect(Buffer.from(token, "base64url")).toHaveLength(32);
    expect(newToken()).not.toBe(token);
  });
});

describe("vectors from another implementation", () => {
  const { sessionId, participantId, trainer, participant } = vectors;

  test("IDs", async () => {
    expect(await idOf(trainer.publicKey)).toBe(sessionId);
    expect(await idOf(participant.publicKey)).toBe(participantId);
  });

  test("tokens", async () => {
    expect(await trainerToken(trainer.scalar, sessionId)).toBe(trainer.token);
    expect(await hashToken(vectors.token.text)).toBe(vectors.token.hash);
  });

  test("a state", async () => {
    const own = await importPrivate(trainer.scalar, trainer.publicKey);
    const key = await sharedKey(own, participant.publicKey, sessionId, "to-trainer");
    const envelope = vectors.state.envelope as Envelope;
    const content = await open(key, { sessionId, participantId: envelope.participantId, direction: "to-trainer", envelope });
    expect(parseState(content)).toEqual(vectors.state.content);
  });

  test("an answer", async () => {
    const own = await importPrivate(participant.scalar, participant.publicKey);
    const key = await sharedKey(own, trainer.publicKey, sessionId, "to-participant");
    const envelope = vectors.answer.envelope as Envelope;
    const content = await open(key, { sessionId, participantId: envelope.participantId, direction: "to-participant", envelope });
    expect(parseAnswer(content)).toEqual(vectors.answer.content);
  });
});

describe("parseState", () => {
  const state = vectors.state.content;
  const message = state.messages[0]!;

  test("accepts a state with nothing to show", () => {
    const empty = { ...state, place: null, progress: null, help: null, messages: [] };
    expect(parseState(empty)).toEqual(empty);
  });

  test("drops unknown fields at every level", () => {
    const extra = { extra: 1 };
    const place = { ...state.place, ...extra };
    expect(
      parseState({
        ...state,
        ...extra,
        place,
        progress: {
          ...extra,
          modules: state.progress.modules.map((module) => ({ ...module, ...extra })),
          boxes: { ...state.progress.boxes, ...extra },
        },
        help: { ...state.help, ...extra, place },
        messages: [{ ...message, ...extra, place }],
      }),
    ).toEqual(state);
  });

  test("accepts the limits themselves", () => {
    const full = {
      ...state,
      name: "n".repeat(60),
      messages: Array.from({ length: 20 }, () => ({ ...message, text: "t".repeat(2000) })),
    };
    expect(parseState(full)).toEqual(full);
  });

  describe("limits", () => {
    const place = (title: number, path: number, heading: number) => ({
      title: "t".repeat(title),
      path: "p".repeat(path),
      heading: "h".repeat(heading),
    });
    const full = place(200, 1000, 200);
    const inEveryPlace = (place: unknown) => ({
      ...state,
      place,
      help: { ...state.help, place },
      messages: [{ ...message, place }],
    });
    const week = 168 * 60 * 60 * 1000;

    test.each([
      ["at the limit", full],
      ["one past it", place(201, 1001, 201)],
    ])("keeps a title, path and heading %s to the limit, wherever a place is", (_, given) => {
      expect(parseState(inEveryPlace(given))).toEqual(inEveryPlace(full));
    });

    test("cuts no character in two", () => {
      const parsed = parseState({ ...state, place: { ...state.place, title: `${"t".repeat(199)}🐢` } });
      expect(parsed.place!.title).toBe("t".repeat(199));
    });

    test.each([
      [100, 200],
      [101, 201],
    ])("keeps at most 100 modules of %i, and 200 characters of a module title of %i", (count, length) => {
      const module = { title: "m".repeat(length), opened: 1, total: 2 };
      const progress = { modules: Array.from({ length: count }, () => module), boxes: { ticked: 0, total: 0 } };
      const { modules } = parseProgress(progress);
      expect(modules).toHaveLength(100);
      expect(modules.every(({ title }) => title === "m".repeat(200))).toBe(true);
    });

    test.each([
      ["a help request", (id: string) => ({ ...state, help: { ...state.help, id } })],
      ["a message", (id: string) => ({ ...state, messages: [{ ...message, id }] })],
    ])("accepts an ID of 64 characters for %s, and refuses a longer one", (_, withId) => {
      expect(parseState(withId("i".repeat(64)))).toEqual(withId("i".repeat(64)));
      expect(() => parseState(withId("i".repeat(65)))).toThrow(expect.objectContaining(unreadable));
    });

    test.each([
      ["at the send", 0, 0],
      ["after the send", 1, 0],
      ["a week before the send", -week, -week],
      ["more than a week before the send", -week - 1, -week],
    ])("keeps a time %s within the range", (_, given, kept) => {
      const at = state.sentAt + given;
      const parsed = parseState({
        ...state,
        help: { ...state.help, openedAt: at },
        messages: [{ ...message, sentAt: at }],
      });
      expect(parsed.help!.openedAt).toBe(state.sentAt + kept);
      expect(parsed.messages[0]!.sentAt).toBe(state.sentAt + kept);
    });
  });

  test.each<[string, unknown]>([
    ["no object", null],
    ["a list", []],
    ["a missing field", { ...state, messages: undefined }],
    ["a name of the wrong type", { ...state, name: 1 }],
    ["an empty name", { ...state, name: "" }],
    ["a blank name", { ...state, name: "  " }],
    ["a name that is too long", { ...state, name: "n".repeat(61) }],
    ["a time that is no number", { ...state, sentAt: "1" }],
    ["a time that is not finite", { ...state, sentAt: Number.NaN }],
    ["a pause of the wrong type", { ...state, paused: 0 }],
    ["a place without a path", { ...state, place: { title: "", heading: null } }],
    ["a heading of the wrong type", { ...state, place: { ...state.place, heading: 1 } }],
    ["a negative count", { ...state, progress: { modules: [], boxes: { ticked: -1, total: 2 } } }],
    ["a fraction", { ...state, progress: { modules: [], boxes: { ticked: 0.5, total: 2 } } }],
    ["modules that are no list", { ...state, progress: { ...state.progress, modules: {} } }],
    ["a help request without an ID", { ...state, help: { ...state.help, id: undefined } }],
    ["a message that is too long", { ...state, messages: [{ ...message, text: "t".repeat(2001) }] }],
    ["too many messages", { ...state, messages: Array.from({ length: 21 }, () => message) }],
  ])("refuses %s", (_, value) => {
    expect(() => parseState(value)).toThrow(expect.objectContaining(unreadable));
  });
});

describe("parseAnswer", () => {
  const answer = vectors.answer.content;

  test("accepts an answer without a help request, and drops unknown fields", () => {
    const plain = { helpId: null, helpStatus: null, messagesSeen: [], time: 1 };
    expect(parseAnswer({ ...plain, extra: 1 })).toEqual(plain);
  });

  test.each<[string, unknown]>([
    ["no object", "done"],
    ["an unknown status", { ...answer, helpStatus: "open" }],
    ["an ID of the wrong type", { ...answer, helpId: 1 }],
    ["a seen message of the wrong type", { ...answer, messagesSeen: [1] }],
    ["a missing time", { ...answer, time: undefined }],
  ])("refuses %s", (_, value) => {
    expect(() => parseAnswer(value)).toThrow(expect.objectContaining(unreadable));
  });
});
