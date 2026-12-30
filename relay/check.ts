// Checks a running relay from end to end: npm run relay:check -- <url>
import { open, parseState, seal, sharedKey, trainerToken, exportPrivate } from "../src/shared/crypto";
import { type ErrorCode, type LiveMessage, PROTOCOL_VERSION, type StoredState } from "../src/shared/protocol";
import { call, isSafeAddress, newPerson, openLive, RelayFailure, startSession } from "./client";

const WAIT = 10_000;

const ADVICE: Partial<Record<ErrorCode, string>> = {
  unauthorised: "Set OWNER_SECRET here to the value that the relay has.",
  "not-configured": "Deploy the relay again with an OWNER_SECRET of 24 characters or more.",
  "version-mismatch": "Update the older side, then run this check again.",
  "server-error": "Run the relay again. On a local relay, set REGION to none.",
};

let step = "";

function advice(error: unknown): string {
  if (error instanceof RelayFailure) {
    return `${error.message} ${(error.code && ADVICE[error.code]) ?? ""}`.trim();
  }
  // `fetch` reports each network failure as a TypeError or a timeout.
  if (error instanceof TypeError || (error instanceof Error && error.name === "TimeoutError")) {
    return "No answer. Check the address, that the relay runs, and that your network does not block it.";
  }
  return error instanceof Error ? error.message : String(error);
}

async function check<T>(name: string, work: () => Promise<T>): Promise<T> {
  step = name;
  const value = await work();
  console.log(`ok  ${name}`);
  return value;
}

async function main(base: string, secret: string): Promise<void> {
  const info = await check("reach the relay", () => call<{ version: number; region: string }>(base, "GET", "/v1/info"));
  if (info.version !== PROTOCOL_VERSION) {
    throw new RelayFailure("version-mismatch", `The relay has version ${info.version}, not ${PROTOCOL_VERSION}.`);
  }
  console.log(`    storage region: ${info.region}`);

  const trainer = await newPerson();
  const token = await trainerToken(await exportPrivate(trainer.keys.privateKey), trainer.id);
  await check("create a session", () => startSession(base, secret, trainer.publicKey, token));
  const path = `/v1/sessions/${trainer.id}`;
  let ended = false;

  try {
    let arrived: (state: StoredState) => void = () => {};
    const state = new Promise<StoredState>((resolve) => {
      arrived = resolve;
    });
    const socket = await check("open the socket", () =>
      openLive(base, trainer.id, token, (message: LiveMessage) => {
        if (message.type === "state") arrived(message.state);
      }),
    );

    const participant = await newPerson();
    const sent = { name: "Check", sentAt: Date.now(), paused: false, place: null, progress: null, help: null, messages: [] };
    await check("send an encrypted state", async () => {
      const key = await sharedKey(participant.keys.privateKey, trainer.publicKey, trainer.id, "to-trainer");
      const envelope = await seal(key, {
        sessionId: trainer.id,
        participantId: participant.id,
        publicKey: participant.publicKey,
        seq: 1,
        direction: "to-trainer",
        content: sent,
      });
      await call(base, "PUT", `${path}/participants/${participant.id}`, participant.token, envelope);
    });

    await check("receive it on the socket", async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("No state arrived. Deploy the relay again.")), WAIT);
      });
      const { envelope } = await Promise.race([state, late]).finally(() => clearTimeout(timer));
      const key = await sharedKey(trainer.keys.privateKey, envelope.publicKey, trainer.id, "to-trainer");
      const content = parseState(await open(key, {
        sessionId: trainer.id,
        participantId: participant.id,
        direction: "to-trainer",
        envelope,
      }));
      if (content.name !== sent.name) throw new Error("The state changed on the way. Deploy the relay again.");
    });

    socket.close();
    await check("end the session", async () => {
      await call(base, "DELETE", path, token);
      ended = true;
    });
    await check("confirm that the session is gone", async () => {
      const gone = await call(base, "GET", path).then(
        () => false,
        (error) => error instanceof RelayFailure && error.code === "not-found",
      );
      if (!gone) throw new Error("The session is still there. Deploy the relay again.");
    });
  } finally {
    // After a failed step, leave nothing on the relay.
    if (!ended) await call(base, "DELETE", path, token).catch(() => {});
  }
}

const base = process.argv[2];
const secret = process.env.OWNER_SECRET;
if (base === undefined || !URL.canParse(base) || !secret) {
  console.error("Usage: OWNER_SECRET=<secret> npm run relay:check -- <url>");
  process.exit(2);
}
if (!isSafeAddress(base)) {
  console.error("The address must use HTTPS, so that nobody reads the owner secret on the way. Only http://localhost can use HTTP.");
  process.exit(2);
}
try {
  await main(base, secret);
  process.exit(0);
} catch (error) {
  console.error(`failed  ${step}: ${advice(error)}`);
  process.exit(1);
}
