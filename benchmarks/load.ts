// A load run with simulated participants, started by hand and never in CI:
// OWNER_SECRET=<secret> npm run relay:load -- <url> [hours] [participants] [seconds between changes]
//
// The first run creates a session and writes it to `.load-session.json`.
// A later run with the same address uses that session again, and first looks for lost states.
// The relay cannot read a content, so the run sends random bytes of the size of a 4 KiB state.
import { readFile, writeFile } from "node:fs/promises";
import { newToken } from "../src/shared/crypto";
import { type Envelope, type LiveMessage, PROTOCOL_VERSION, type StoredState } from "../src/shared/protocol";
import { call, newPerson, openLive, type Person, RelayFailure, startSession } from "../relay/client";

const STATE_FILE = ".load-session.json";
/** A 4 KiB bucket and the AES-GCM tag. */
const CONTENT_BYTES = 4096 + 16;

interface Saved {
  base: string;
  sessionId: string;
  token: string;
  /** `seq` is the last one that the relay accepted, or 0. */
  participants: (Person & { seq: number })[];
}

const [base, hours = 8, count = 40, interval = 60] = [process.argv[2], ...process.argv.slice(3).map(Number)];
const secret = process.env.OWNER_SECRET;
if (typeof base !== "string" || !URL.canParse(base) || !secret) {
  console.error("Usage: OWNER_SECRET=<secret> npm run relay:load -- <url> [hours] [participants] [seconds]");
  process.exit(2);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const random = (bytes: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
const save = (saved: Saved) => writeFile(STATE_FILE, JSON.stringify(saved), { mode: 0o600 });

async function create(url: string, ownerSecret: string): Promise<Saved> {
  const trainer = await newPerson();
  const token = newToken();
  await startSession(url, ownerSecret, trainer.publicKey, token);
  const participants = await Promise.all(
    Array.from({ length: count }, async () => {
      const { keys: _, ...person } = await newPerson();
      return { ...person, seq: 0 };
    }),
  );
  return { base: url, sessionId: trainer.id, token, participants };
}

const previous: Saved | null = await readFile(STATE_FILE, "utf8").then(JSON.parse, () => null);
const saved = previous?.base === base ? previous : await create(base, secret);
const path = `/v1/sessions/${saved.sessionId}`;

/** The participants whose last accepted state the relay does not hold. */
async function lost(): Promise<number> {
  const { states } = await call<{ states: StoredState[] }>(base as string, "GET", `${path}/states`, saved.token);
  const held = new Map(states.map((state) => [state.participantId, state.envelope.seq]));
  // A send with no reply can still arrive, so a higher `seq` is not a loss.
  return saved.participants.filter(({ id, seq }) => seq > 0 && (held.get(id) ?? 0) < seq).length;
}

const lostBefore = await lost();
console.log(new Date().toISOString(), previous === saved ? "same session" : "new session", `lost before: ${lostBefore}`);
await save(saved);

const sentAt = new Map<string, number>();
const delays: number[] = [];
const refused: Record<string, number> = {};
let sent = 0;
let accepted = 0;
let drops = 0;
let over = false;

function received(message: LiveMessage): void {
  if (message.type !== "state") return;
  const key = `${message.state.participantId}:${message.state.envelope.seq}`;
  const start = sentAt.get(key);
  if (start === undefined) return;
  sentAt.delete(key);
  delays.push(Date.now() - start);
}

async function connect(): Promise<WebSocket> {
  const socket = await openLive(base as string, saved.sessionId, saved.token, received);
  socket.onclose = (event) => {
    if (over) return;
    drops += 1;
    console.log(new Date().toISOString(), `socket closed with code ${event.code}`);
    reconnect();
  };
  return socket;
}

function reconnect(): void {
  setTimeout(() => {
    if (over) return;
    connect().then((next) => (socket = next), reconnect);
  }, 1000);
}

function report(): string {
  const sorted = [...delays].sort((a, b) => a - b);
  const at = (part: number) => sorted[Math.min(sorted.length - 1, Math.floor(part * sorted.length))];
  const fast = sorted.filter((delay) => delay < 1000).length;
  return JSON.stringify({
    sent,
    accepted,
    received: delays.length,
    refused,
    drops,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: at(1),
    under1sOfSent: sent === 0 ? null : Number((fast / sent).toFixed(4)),
  });
}

let socket = await connect();
const end = Date.now() + hours * 3_600_000;
const tick = setInterval(() => {
  console.log(new Date().toISOString(), report());
  void save(saved);
}, 300_000);

await Promise.all(
  saved.participants.map(async (participant) => {
    await sleep(Math.random() * interval * 1000);
    while (Date.now() < end) {
      const next = Date.now() + interval * 1000;
      const seq = Date.now();
      const envelope: Envelope = {
        version: PROTOCOL_VERSION,
        participantId: participant.id,
        publicKey: participant.publicKey,
        seq,
        nonce: random(12),
        ciphertext: random(CONTENT_BYTES),
      };
      sent += 1;
      sentAt.set(`${participant.id}:${seq}`, seq);
      try {
        await call(base, "PUT", `${path}/participants/${participant.id}`, participant.token, envelope);
        accepted += 1;
        participant.seq = seq;
      } catch (error) {
        const reason = error instanceof RelayFailure ? (error.code ?? "not-a-relay") : (error as Error).name;
        refused[reason] = (refused[reason] ?? 0) + 1;
        console.log(new Date().toISOString(), `send refused: ${reason}`);
      }
      await sleep(Math.max(0, next - Date.now()));
    }
  }),
);

await sleep(3000);
clearInterval(tick);
over = true;
socket.close();
await save(saved);
console.log(new Date().toISOString(), "FINAL", report(), `lost: ${await lost()}`);
process.exit(0);
