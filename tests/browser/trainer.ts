// A trainer without a page: it starts a session on the local relay and reads what arrives.
import { readFileSync } from "node:fs";
import { call, newPerson, startSession } from "../../relay/client";
import { open, parseState, seal, sharedKey } from "../../src/shared/crypto";
import type { Answer, ParticipantState, StoredState } from "../../src/shared/protocol";

export const RELAY = "http://localhost:8787";

// A `.dev.vars` that exists already can hold another secret than the example.
const ownerSecret = () => /^OWNER_SECRET=(.+)$/m.exec(readFileSync("relay/.dev.vars", "utf8"))![1]!;

export async function newSession() {
  const { id: sessionId, keys, publicKey, token } = await newPerson();
  await startSession(RELAY, ownerSecret(), publicKey, token);
  const address = `/v1/sessions/${sessionId}`;

  const rows = async () => (await call<{ states: StoredState[] }>(RELAY, "GET", `${address}/states`, token)).states;

  return {
    joinLink: (path: string) => `${path}#checkin=${sessionId}`,
    rows,

    async states(): Promise<ParticipantState[]> {
      const direction = "to-trainer";
      return Promise.all(
        (await rows()).map(async ({ envelope }) => {
          const key = await sharedKey(keys.privateKey, envelope.publicKey, sessionId, direction);
          return parseState(await open(key, { sessionId, direction, envelope }));
        }),
      );
    },

    /** Answers the only participant. */
    async answer(content: Omit<Answer, "time">): Promise<void> {
      const { envelope } = (await rows())[0]!;
      const { participantId } = envelope;
      const direction = "to-participant";
      const time = Date.now();
      const key = await sharedKey(keys.privateKey, envelope.publicKey, sessionId, direction);
      const answer = await seal(key, {
        sessionId,
        participantId,
        publicKey,
        seq: time,
        direction,
        content: { ...content, time },
      });
      await call(RELAY, "PUT", `${address}/participants/${participantId}/answer`, token, answer);
    },

    async end(): Promise<void> {
      await call(RELAY, "DELETE", address, token);
    },
  };
}
