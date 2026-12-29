// Encryption between a participant and the trainer, with Web Crypto only.
// Every binary value is base64url without padding.
import {
  type Answer,
  type Envelope,
  type Help,
  LIMITS,
  type Message,
  type ModuleProgress,
  type ParticipantState,
  type Place,
  type Progress,
  PROTOCOL_VERSION,
} from "./protocol";

export type Direction = "to-trainer" | "to-participant";

type Bytes = Uint8Array<ArrayBuffer>;

const CURVE = { name: "ECDH", namedCurve: "P-256" } as const;
const KEY_BYTES = 32;
const ID_BYTES = 16;
const NONCE_BYTES = 12;
const LENGTH_BYTES = 4;
/** AES-GCM adds its tag to the padded content. */
const TAG_BYTES = 16;

export class SealError extends Error {
  override readonly name = "SealError";

  constructor(readonly reason: "too-large" | "unreadable") {
    super(reason === "too-large" ? "The content is too large to send." : "The content cannot be read.");
  }
}

/** Gives every failure the same error, so it tells nothing about the key or the content. */
async function readable<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    throw new SealError("unreadable");
  }
}

function utf8(text: string): Bytes {
  return new TextEncoder().encode(text);
}

function toText(bytes: Bytes): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function toBytes(text: string): Bytes {
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function sha256(bytes: Bytes): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

export function newKeyPair(extractable: boolean): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(CURVE, extractable, ["deriveBits"]);
}

export async function publicKeyText(key: CryptoKey): Promise<string> {
  return toText(new Uint8Array(await crypto.subtle.exportKey("raw", key)));
}

function importPublic(publicKey: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", toBytes(publicKey), CURVE, true, []);
}

/** The ID of a session or of a participant. */
export async function idOf(publicKey: string): Promise<string> {
  return toText((await sha256(toBytes(publicKey))).slice(0, ID_BYTES));
}

/** A new key pair, with the ID that belongs to it. */
export async function newIdentity(extractable: boolean) {
  const keys = await newKeyPair(extractable);
  const publicKey = await publicKeyText(keys.publicKey);
  return { id: await idOf(publicKey), keys, publicKey };
}

export async function exportPrivate(key: CryptoKey): Promise<string> {
  const { d } = await crypto.subtle.exportKey("jwk", key);
  return d!;
}

function agree(own: CryptoKey, other: CryptoKey): Promise<ArrayBuffer> {
  return crypto.subtle.deriveBits({ name: "ECDH", public: other }, own, KEY_BYTES * 8);
}

export function importPrivate(scalar: string, publicKey: string): Promise<CryptoKey> {
  return readable(async () => {
    const other = await importPublic(publicKey);
    const { x, y } = await crypto.subtle.exportKey("jwk", other);
    const jwk = { kty: "EC", crv: CURVE.namedCurve, x, y, d: scalar };
    const key = await crypto.subtle.importKey("jwk", jwk, CURVE, false, ["deriveBits"]);

    // Firefox and WebKit accept a scalar that does not match the point.
    // Both sides of an exchange with a new pair agree only if the two match.
    const probe = await newKeyPair(false);
    const mine = toText(new Uint8Array(await agree(key, probe.publicKey)));
    const theirs = toText(new Uint8Array(await agree(probe.privateKey, other)));
    if (mine !== theirs) throw new Error("The private key does not match the public key.");
    return key;
  });
}

function hkdf(sessionId: string, info: string): HkdfParams {
  return { name: "HKDF", hash: "SHA-256", salt: toBytes(sessionId), info: utf8(`checkin v1 ${info}`) };
}

export async function trainerToken(scalar: string, sessionId: string): Promise<string> {
  const secret = await crypto.subtle.importKey("raw", toBytes(scalar), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(hkdf(sessionId, "trainer token"), secret, KEY_BYTES * 8);
  return toText(new Uint8Array(bits));
}

export function newToken(): string {
  return toText(crypto.getRandomValues(new Uint8Array(KEY_BYTES)));
}

/** Hashes the text of the token, so the relay can hash any input without an error. */
export async function hashToken(token: string): Promise<string> {
  return toText(await sha256(utf8(token)));
}

export function sharedKey(
  own: CryptoKey,
  otherPublic: string,
  sessionId: string,
  direction: Direction,
): Promise<CryptoKey> {
  return readable(async () => {
    const bits = await agree(own, await importPublic(otherPublic));
    const secret = await crypto.subtle.importKey("raw", bits, "HKDF", false, ["deriveKey"]);
    return crypto.subtle.deriveKey(
      hkdf(sessionId, direction),
      secret,
      { name: "AES-GCM", length: KEY_BYTES * 8 },
      false,
      ["encrypt", "decrypt"],
    );
  });
}

function gcm(
  nonce: Bytes,
  a: { sessionId: string; participantId: string; seq: number; direction: Direction },
): AesGcmParams {
  const parts = ["checkin", PROTOCOL_VERSION, a.sessionId, a.participantId, a.seq, a.direction];
  return { name: "AES-GCM", iv: nonce, additionalData: utf8(parts.join("|")) };
}

/** The length of each ciphertext that `seal` can make, as text. The relay accepts no other. */
export const CIPHERTEXT_LENGTHS: readonly number[] = LIMITS.buckets.map(
  // base64url without padding has 4 characters for each 3 bytes, rounded up.
  (bucket) => Math.ceil(((bucket + TAG_BYTES) * 4) / 3),
);

/** Writes the length and the content, then zeros up to the next bucket. */
function pad(content: Bytes): Bytes {
  const size = LIMITS.buckets.find((bucket) => bucket >= LENGTH_BYTES + content.length);
  if (size === undefined) throw new SealError("too-large");
  const padded = new Uint8Array(size);
  new DataView(padded.buffer).setUint32(0, content.length);
  padded.set(content, LENGTH_BYTES);
  return padded;
}

/** Whether `seal` accepts the content. */
export function fits(content: unknown): boolean {
  return LENGTH_BYTES + utf8(JSON.stringify(content)).length <= Math.max(...LIMITS.buckets);
}

function unpad(padded: ArrayBuffer): Bytes {
  const length = new DataView(padded).getUint32(0);
  return new Uint8Array(padded, LENGTH_BYTES, length);
}

export async function seal(
  key: CryptoKey,
  a: {
    sessionId: string;
    participantId: string;
    publicKey: string;
    seq: number;
    direction: Direction;
    content: unknown;
  },
): Promise<Envelope> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const padded = pad(utf8(JSON.stringify(a.content)));
  const ciphertext = await crypto.subtle.encrypt(gcm(nonce, a), key, padded);
  return {
    version: PROTOCOL_VERSION,
    participantId: a.participantId,
    publicKey: a.publicKey,
    seq: a.seq,
    nonce: toText(nonce),
    ciphertext: toText(new Uint8Array(ciphertext)),
  };
}

/**
 * `participantId` is the participant that the envelope must be for.
 * The content is not checked: give it to `parseState` or `parseAnswer`.
 */
export function open<T>(
  key: CryptoKey,
  a: { sessionId: string; participantId: string; direction: Direction; envelope: Envelope },
): Promise<T> {
  return readable(async () => {
    const { version, participantId, publicKey, seq, nonce, ciphertext } = a.envelope;
    if (version !== PROTOCOL_VERSION) throw new Error("The version is not known.");
    if (participantId !== a.participantId) throw new Error("The envelope is of another participant.");
    // Without this, a participant could use their own key under the ID of another one.
    const sender = a.direction === "to-trainer" ? participantId : a.sessionId;
    if ((await idOf(publicKey)) !== sender) throw new Error("The key does not match the ID.");

    const algorithm = gcm(toBytes(nonce), { ...a, seq });
    const padded = await crypto.subtle.decrypt(algorithm, key, toBytes(ciphertext));
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(unpad(padded))) as T;
  });
}

function check(valid: boolean): asserts valid {
  if (!valid) throw new SealError("unreadable");
}

function record(value: unknown): Record<string, unknown> {
  check(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function text(value: unknown, longest = Number.POSITIVE_INFINITY): string {
  check(typeof value === "string" && value.length <= longest);
  return value;
}

/** Cuts and does not refuse, so that a long page title loses nobody. No character is cut in two. */
function short(value: unknown, longest: number): string {
  return text(value).slice(0, longest).replace(/[\uD800-\uDBFF]$/, "");
}

function time(value: unknown): number {
  check(Number.isFinite(value));
  return value as number;
}

/** A request or a message is not newer than the send, and not older than the longest session. */
function timeBefore(value: unknown, sentAt: number): number {
  return Math.min(Math.max(time(value), sentAt - LIMITS.sessionHours * 3_600_000), sentAt);
}

function count(value: unknown): number {
  check(Number.isSafeInteger(value) && (value as number) >= 0);
  return value as number;
}

function list<T>(value: unknown, item: (value: unknown) => T, longest = Number.POSITIVE_INFINITY): T[] {
  check(Array.isArray(value) && value.length <= longest);
  return value.map((entry) => item(entry));
}

function orNull<T>(value: unknown, parse: (value: unknown) => T): T | null {
  return value === null ? null : parse(value);
}

function parsePlace(value: unknown): Place {
  const { title, path, heading } = record(value);
  return {
    title: short(title, LIMITS.title),
    path: short(path, LIMITS.path),
    heading: orNull(heading, (value) => short(value, LIMITS.heading)),
  };
}

function parseModule(value: unknown): ModuleProgress {
  const { title, opened, total } = record(value);
  return { title: short(title, LIMITS.title), opened: count(opened), total: count(total) };
}

export function parseProgress(value: unknown): Progress {
  const { modules, boxes } = record(value);
  const { ticked, total } = record(boxes);
  return {
    modules: list(modules, parseModule).slice(0, LIMITS.modules),
    boxes: { ticked: count(ticked), total: count(total) },
  };
}

function parseHelp(value: unknown, sentAt: number): Help {
  const { id, openedAt, place } = record(value);
  return { id: text(id, LIMITS.id), openedAt: timeBefore(openedAt, sentAt), place: parsePlace(place) };
}

function parseMessage(value: unknown, sentAt: number): Message {
  const message = record(value);
  return {
    id: text(message.id, LIMITS.id),
    text: text(message.text, LIMITS.message),
    sentAt: timeBefore(message.sentAt, sentAt),
    place: parsePlace(message.place),
  };
}

export function parseState(value: unknown): ParticipantState {
  const state = record(value);
  const name = text(state.name, LIMITS.name);
  check(name.trim() !== "");
  check(typeof state.paused === "boolean");
  const sentAt = time(state.sentAt);
  return {
    name,
    sentAt,
    paused: state.paused,
    place: orNull(state.place, parsePlace),
    progress: orNull(state.progress, parseProgress),
    help: orNull(state.help, (help) => parseHelp(help, sentAt)),
    messages: list(state.messages, (message) => parseMessage(message, sentAt), LIMITS.messages),
  };
}

export function parseAnswer(value: unknown): Answer {
  const { helpId, helpStatus, messagesSeen, time: sentAt } = record(value);
  check(helpStatus === null || helpStatus === "seen" || helpStatus === "done");
  return {
    helpId: orNull(helpId, text),
    helpStatus,
    messagesSeen: list(messagesSeen, (id) => text(id)),
    time: time(sentAt),
  };
}
