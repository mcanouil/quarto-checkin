# Checkin relay

The relay is one Cloudflare Worker with one Durable Object (a small server with its own database) for each session.
It passes encrypted states from participants to the trainer.
It cannot read a name, a page title, a message or a key.

Run each command on this page from the root of the repository.

## Deploy

You need Node.js 22.12 or later and a Cloudflare account.
The free plan is sufficient.

1. Install the dependencies with `npm ci`.
2. Sign in with `npx cf auth login`.
3. Write the owner secret to a file outside the repository:

   ```bash
   (umask 077 && echo "OWNER_SECRET=$(openssl rand -hex 32)" > ~/checkin-relay.env)
   ```

4. Deploy the relay, with the address of your course website:

   ```bash
   ALLOWED_ORIGINS=https://example.github.io npm run relay:deploy -- --secrets-file ~/checkin-relay.env
   ```

5. Copy the `workers.dev` address that the command prints.
6. Check the relay:

   ```bash
   set -a && . ~/checkin-relay.env && set +a
   npm run relay:check -- https://checkin-relay.<account>.workers.dev
   ```

A new address can take a minute to answer.
If the check fails at `reach the relay`, wait, then run it again.

Each line of the check starts with `ok`.
If a step fails, the check names the step, tells you what to change, and exits with code 1.

Keep the owner secret.
The trainer page asks for it to start a session.

## Settings

| Setting | Value | Default |
| --- | --- | --- |
| `OWNER_SECRET` | A secret of 24 characters or more. Only its holder can start a session. | None. The relay refuses to start a session. |
| `ALLOWED_ORIGINS` | The web origins of your course websites, with a comma or a space between them. An origin is the scheme, host and port, for example `https://example.github.io`. | None. No website can use the relay. |
| `REGION` | `eu` stores the data in the European Union. `none` lets Cloudflare select the place. | `eu`. |

The `eu` setting applies to stored data.
A request can pass through a Cloudflare location outside the European Union.

## Networks that block the relay

Some company filters block every `workers.dev` address.
The trainer and the participants cannot use the relay from such a network.
Before a workshop, open `https://checkin-relay.<account>.workers.dev/v1/info` on the network of the participants.
The relay works on that network if the page shows a version and a region.

## Update

Update the repository, then deploy again with `ALLOWED_ORIGINS` and `REGION`:

```bash
npm ci
ALLOWED_ORIGINS=https://example.github.io npm run relay:deploy
```

Give each value that you gave before.
A deployment does not keep the earlier values of `ALLOWED_ORIGINS` and `REGION`.
The command stops if `ALLOWED_ORIGINS` is empty.
If you change `REGION`, the relay loses access to the sessions that exist.

To change the owner secret, add `--secrets-file` with the new file.

## Remove

This command deletes the relay and all the data of all sessions:

```bash
npx cf workers delete checkin-relay
```

You cannot undo it.

## Run it on your computer

```bash
cp relay/.dev.vars.example relay/.dev.vars
npm run relay:dev
```

The relay listens on `http://localhost:8787` and uses no storage region.
In a second terminal, check it with the secret from `relay/.dev.vars`:

```bash
OWNER_SECRET=local-owner-secret-for-development npm run relay:check -- http://localhost:8787
```

To use the local relay from a website, set `ALLOWED_ORIGINS` when you start it.

## Load run

The load run simulates 40 participants who each send one state a minute, for 8 hours:

```bash
OWNER_SECRET=<secret> npm run relay:load -- <url>
```

You can add the number of hours, participants and seconds between sends after the address.
The run writes the session to `.load-session.json`, which holds its tokens.
A second run with the same address uses the same session while that file exists.
A session ends 72 hours after its start.
To start a new session, delete the file.
The `lost` count is the number of participants whose last accepted state the relay does not hold.

## Message format

This section is sufficient to write another relay.
The types are in [`src/shared/protocol.ts`](../src/shared/protocol.ts), and the encryption is in [`src/shared/crypto.ts`](../src/shared/crypto.ts).

### Values

- Binary values are base64url text without padding.
- A public key is an uncompressed P-256 point of 65 bytes (87 characters).
- The ID of a session or participant is the first 16 bytes of the SHA-256 of the public key (22 characters).
- A token is 32 bytes (43 characters).
- The hash of a token is the SHA-256 of the token text, not of its bytes.
- A time is a number of milliseconds since 1 January 1970 UTC.

### Requests

Each request except `GET /v1/info` carries the header `x-checkin-version: 1`.
A token travels in `authorization: Bearer <token>`.
Bodies and replies are JSON.

| Request | Token | Body | Reply |
| --- | --- | --- | --- |
| `GET /v1/info` | None. | None. | `{ version, region }` |
| `POST /v1/sessions` | Owner secret. | `{ publicKey, trainerTokenHash, expiresAfter }` | `{ sessionId, expiresAt }` |
| `GET /v1/sessions/:id` | None. | None. | `{ publicKey, expiresAt, joining }` |
| `PATCH /v1/sessions/:id` | Trainer. | `{ joining }` | `{}` |
| `DELETE /v1/sessions/:id` | Trainer. | None. | `{}` |
| `PUT /v1/sessions/:id/participants/:pid` | Participant. | Envelope. | `{ answer, expiresAt }` |
| `GET /v1/sessions/:id/participants/:pid` | Participant. | None. | `{ answer, expiresAt }` |
| `DELETE /v1/sessions/:id/participants/:pid` | Participant or trainer. | None. | `{}` |
| `PUT /v1/sessions/:id/participants/:pid/answer` | Trainer. | Envelope. | `{}` |
| `GET /v1/sessions/:id/states` | Trainer. | None. | `{ now, joining, expiresAt, states }` |
| `GET /v1/sessions/:id/live?version=1` | Trainer, in the first message. | None. | WebSocket. |

`answer` is an envelope or `null`.
Each item of `states` is `{ participantId, envelope, answer, receivedAt }`.

### Envelope

```json
{ "version": 1, "participantId": "…", "publicKey": "…", "seq": 1, "nonce": "…", "ciphertext": "…" }
```

The relay keeps these six fields only.
`seq` is a whole number of 0 or more.
`nonce` has 16 characters.

In a state, `publicKey` is the key of the participant, and its ID must equal `participantId`.
In an answer, `publicKey` is the key of the session, `participantId` is the receiver, and `seq` is the time of the answer.

### Encryption

The relay does not decrypt.
The browser derives an AES-256-GCM key with ECDH on P-256 and HKDF-SHA-256.

- The HKDF salt is the 16 bytes of the session ID.
- The HKDF info is `checkin v1 to-trainer` or `checkin v1 to-participant`.
- The authenticated data is the text `checkin|1|<sessionId>|<participantId>|<seq>|<direction>`.
- Before encryption, the content is a 4-byte big-endian length, then UTF-8 JSON, then zeros up to 1, 4, 16 or 64 KiB.

The trainer token is 32 bytes of HKDF-SHA-256 from the private key of the trainer, with the same salt and the info `checkin v1 trainer token`.

### Rules

- `expiresAfter` is a whole number of hours from 1 to 168.
- A second session with the same public key is a `bad-request`.
- A relay stores token hashes, never tokens.
- The first state of a participant ID sets its token. Later requests for that ID need the same token.
- The `seq` of a state must be higher than the stored one. The `seq` of an answer must not be lower than the stored one.
- A session holds 100 participants at most.
- A request body holds 98,304 bytes at most.
- A participant can send 30 states a minute.
- If `joining` is `false`, a new participant ID gets `closed`. Known participants continue to send.
- A removal by the trainer blocks the participant ID. A participant who leaves can join again.
- A participant can delete an ID with no state, and the reply is `{}`.
- At `expiresAt`, each request gets `not-found`, and the relay deletes the session.
- Send `not-found` only for a session that is over or unknown, because a client then deletes its keys.
- A request with an `origin` header must come from an allowed origin. The relay answers the preflight of such an origin.
- A request without an `origin` header needs only its token.
- Do not write an ID, a token or content to a log or an error.

### Errors

An error reply is `{ "relay": "checkin", "code": "…", "message": "…" }`.
The `message` tells the reader what to do.

| Code | Status |
| --- | --- |
| `bad-request` | 400 |
| `version-mismatch` | 400 |
| `unauthorised` | 401 |
| `blocked` | 403 |
| `origin-refused` | 403 |
| `not-found` | 404 |
| `closed` | 409 |
| `full` | 409 |
| `stale-seq` | 409 |
| `too-large` | 413 |
| `rate-limited` | 429 |
| `server-error` | 500 |
| `not-configured` | 503 |

### Live socket

The first message of the client is `{ "token": "…" }`.
A wrong token closes the socket with code 4401.
A socket that sent no token within 5 seconds gets no message, and the relay closes it with code 4401.
The relay answers the text `ping` with the text `pong`.

| Message | When |
| --- | --- |
| `{ "type": "ready", "now": … }` | The token is correct. |
| `{ "type": "state", "state": … }` | A state or an answer arrives. |
| `{ "type": "removed", "participantId": "…" }` | A participant leaves, or the trainer removes one. |
| `{ "type": "session", "joining": … }` | The trainer opens or closes the session to new participants. |
| `{ "type": "ended" }` | The session is over. The relay then closes the socket with code 1000. |
