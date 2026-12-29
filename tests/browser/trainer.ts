// A trainer without a page: it starts a session on the local relay and reads what arrives.
import { readFileSync } from "node:fs";
import { newPerson, startSession } from "../../relay/client";
import { relayClient } from "../../src/browser/relay-client";
import {
  exportPrivate,
  open,
  parseState,
  seal,
  sharedKey,
  trainerToken,
} from "../../src/shared/crypto";
import type { Answer, ParticipantState } from "../../src/shared/protocol";

export const RELAY = "http://localhost:8787";
const relay = relayClient(RELAY);

// A `.dev.vars` that exists already can hold another secret than the example.
export const ownerSecret = () => /^OWNER_SECRET=(.+)$/m.exec(readFileSync("relay/.dev.vars", "utf8"))![1]!;

export async function newSession() {
  const { id: sessionId, keys, publicKey, token } = await newPerson();
  await startSession(RELAY, ownerSecret(), publicKey, token);

  const rows = async () => (await relay.states(sessionId, token)).states;

  return {
    joinLink: (path: string) => `${path}#checkin=${sessionId}`,
    rows,

    async states(): Promise<ParticipantState[]> {
      const direction = "to-trainer";
      return Promise.all(
        (await rows()).map(async ({ participantId, envelope }) => {
          const key = await sharedKey(keys.privateKey, envelope.publicKey, sessionId, direction);
          return parseState(await open(key, { sessionId, participantId, direction, envelope }));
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
      await relay.putAnswer(sessionId, participantId, token, answer);
    },

    async end(): Promise<void> {
      await relay.endSession(sessionId, token);
    },
  };
}

/** A session whose trainer link a page can open, with participants who have no page. */
export async function newLinkedSession() {
  const { id: sessionId, keys, publicKey } = await newPerson();
  const scalar = await exportPrivate(keys.privateKey);
  const token = await trainerToken(scalar, sessionId);
  await startSession(RELAY, ownerSecret(), publicKey, token);

  return {
    trainerLink: (path: string) => `${path}#checkin-trainer=${sessionId}.${scalar}`,
    end: () => relay.endSession(sessionId, token),

    /**
     * What anyone with the join link can send from a script: a join that the relay accepts, with a state that the
     * trainer cannot read. The content is sealed for another key than the one of the session.
     */
    async addUnreadable(): Promise<void> {
      const person = await newPerson();
      const direction = "to-trainer";
      const key = await sharedKey(person.keys.privateKey, person.publicKey, sessionId, direction);
      const envelope = await seal(key, {
        sessionId,
        participantId: person.id,
        publicKey: person.publicKey,
        seq: 1,
        direction,
        content: {},
      });
      await relay.putState(sessionId, person.token, envelope);
    },

    /** Adds one participant. The function that it returns sends their next state. */
    async add(state: Partial<ParticipantState> & { name: string }) {
      const person = await newPerson();
      const direction = "to-trainer";
      const key = await sharedKey(person.keys.privateKey, publicKey, sessionId, direction);
      let seq = 0;
      const send = async (content: ParticipantState) => {
        const envelope = await seal(key, {
          sessionId,
          participantId: person.id,
          publicKey: person.publicKey,
          seq: ++seq,
          direction,
          content,
        });
        await relay.putState(sessionId, person.token, envelope);
      };
      const first: ParticipantState = {
        sentAt: Date.now(),
        paused: false,
        place: null,
        progress: null,
        help: null,
        messages: [],
        ...state,
      };
      await send(first);
      return (next: Partial<ParticipantState>) => send({ ...first, sentAt: Date.now(), ...next });
    },
  };
}
