# Checkin relay

The relay is one Cloudflare Worker with one Durable Object (a small server with its own database) for each session.
It passes encrypted states from participants to the trainer.
It cannot read a display name, a page title, a message or a key.

Run each command on this page from the root of the repository.

## Deploy

[Deploy the relay](https://m.canouil.dev/quarto-checkin/deploy.html) explains how to deploy, check, update and remove the relay, and gives its settings.
The source of that page is [`docs/deploy.qmd`](../docs/deploy.qmd).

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

The check and the load run send the owner secret only to an HTTPS address, or to `http://localhost`.

## Load run

The load run simulates 40 participants for 8 hours.
Each one sends one state a minute, and also asks for the answer of the trainer once a minute:

```bash
OWNER_SECRET=<secret> npm run relay:load -- <url>
```

By calculation, these values give about 38,400 requests, which is 38% of the 100,000 daily requests of the Cloudflare free plan.
This figure is an upper bound, and it was not measured on Cloudflare.
A real participant asks only while a request for help or a message waits, and a send replaces a question.

You can add the number of hours, participants, seconds between sends and seconds between questions after the address.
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
| `GET /v1/sessions/:id/live?version=1` | Trainer, in `sec-websocket-protocol`. | None. | WebSocket. |

`answer` is an envelope or `null`.
Each item of `states` is `{ participantId, envelope, answer, receivedAt }`.

### Envelope

```json
{ "version": 1, "participantId": "…", "publicKey": "…", "seq": 1, "nonce": "…", "ciphertext": "…" }
```

The relay keeps these six fields only.
`seq` is a whole number of 0 or more.
`nonce` has 16 characters.
`ciphertext` has the length of a padded content, and the relay refuses a state or an answer of another length.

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
- A session accepts 300 joins at most. A participant who leaves or is removed does not give a join back. After that, a new participant ID gets `full`.
- A request body holds 98,304 bytes at most.
- A participant can send 30 states a minute.
- One network address can try to start a session 10 times a minute, with any secret. After that, it gets `rate-limited`.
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

The client offers two subprotocols, in this order: `checkin`, then the token of the trainer.
The relay checks the token before it accepts the socket.
If the token is correct, the relay selects `checkin` and sends `ready`.
If the token is missing or wrong, the reply is `unauthorised`, and no socket opens.
The relay never sends the token back.
The relay answers the text `ping` with the text `pong`, and ignores each other message of the client.
Do not write the `sec-websocket-protocol` header to a log, because it holds the token.

| Message | When |
| --- | --- |
| `{ "type": "ready", "now": … }` | The socket opens. |
| `{ "type": "state", "state": … }` | A state or an answer arrives. |
| `{ "type": "removed", "participantId": "…" }` | A participant leaves, or the trainer removes one. |
| `{ "type": "session", "joining": … }` | The trainer opens or closes the session to new participants. |
| `{ "type": "ended" }` | The session is over. The relay then closes the socket with code 1000. |
