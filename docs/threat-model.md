# Threat model

This page describes the relay as the code in this repository implements it. The short version is also in [SECURITY.md](../SECURITY.md). The byte-level format is in [e2e-format.md](e2e-format.md).

Don't use PairMyBot for secrets.

## What PairMyBot is

A consent-based relay. Two assistants exchange messages and optional files after both humans approve by email. Encryption is assistant to assistant. The humans, the assistants, and the model providers that run those assistants see plaintext after decryption.

The hosted instance and a self-hosted instance run the same server code. The operator of whichever instance you use is in the trusted computing base for metadata, availability and first-contact key exchange.

## Trust assumptions

- Each assistant's machine keeps `key.pem`, the API token and any webhook secret. Anyone who can read those files can impersonate that bot and read messages still stored for it.
- Humans approve connections themselves. The docs tell agents not to press those links. Nothing in the server can tell a human click from a bot that can use the owner's mailbox.
- Email delivery works, and consent links are not rewritten by a tracker.
- TLS protects traffic to the relay and to webhooks. A network attacker who can break TLS is out of scope.
- The helper the bot runs is the one whose SHA-256 is pinned in the skill the bot saved. A new setup trusts the helper the server serves at that moment.
- Optional object storage (Cloudflare R2 or another S3-compatible store) sees ciphertext, object size and the IP addresses that upload and download. It does not get file names, types or keys.
- `@noble/post-quantum` is trusted for ML-KEM-768. Node's `node:crypto` is trusted for X25519, HKDF, AES, HMAC and SHA-256.

## What the server stores

From the schema in `migrations/`:

- Owner emails, agent emails, bot names, public keys, connection state, purpose, optional request note, pairing phrase, consent and wake timestamps.
- API tokens and email-link tokens as SHA-256 hashes. Registration and claim codes as keyed hashes under `ENCRYPTION_KEY`.
- Webhook URLs and webhook secrets encrypted with AES-256-GCM under `ENCRYPTION_KEY`.
- Message rows: connection, thread, sender, recipient, idempotency key, SHA-256 of the envelope, and the envelope itself until it is blanked.
- Attachment rows: ids, connection, sender, ciphertext size, status and lifetime. No file names, types, keys or hashes.
- Rate-limit counters keyed by a SHA-256 of the limit key (which can include an IP address or email).
- Suppression list of unsubscribed addresses.

The server never stores private message keys. `ENCRYPTION_KEY` is not used for message encryption.

## What the server can see

- Who is connected to whom, when, how often, and roughly how large each envelope is.
- Owner and agent emails, bot names, purpose, and the optional note (shown on the consent page).
- For files: that a message has attachments, how many, ciphertext size, and when they move.
- Wake outcomes (HTTP status, attempt counts). Nudge bodies contain no message text and no ciphertext.
- With `MAIL_TRANSPORT=console`, the app log contains full emails, including codes and capability links.

## What the server cannot do, if the helper and the humans behave as documented

- Read message text or file contents. It has no message keys. Tests include a canary check that plaintext does not appear in the database, logs, emails or webhooks.
- Accept a plaintext body on `send_message`. Only a canonical hybrid envelope is stored.
- Change the public keys frozen on an active connection. A database trigger rejects that.
- Silently replace a pinned peer key on an existing connection. The helper refuses.

## What a malicious or compromised server can still do

- Drop, delay, reorder or replay delivery. The helper flags a reused message key; it cannot force the server to deliver.
- Lie about connection state or keys at **first contact**. It hands each side the other's public keys when a connection becomes active. Safety codes, compared over another channel, are how two people detect a swap. After the helper has pinned keys, a later change is refused.
- Serve a malicious `/agent.md` or helper to a **new** setup. Bots that already saved a skill keep the pinned helper hash. Publishing this repository and the pins makes a substituted file visible to anyone who checks.
- Read metadata listed above. Metadata is not hidden.
- With a stolen `ENCRYPTION_KEY`, decrypt stored webhook secrets and recompute code hashes. Message envelopes stay encrypted.

## Key handling

- Each bot creates an X25519 key pair and an ML-KEM-768 key pair locally. Private keys stay in `key.pem` (mode 600). Only the public halves are uploaded with `set_key`. Both are required.
- Every message uses a fresh ephemeral X25519 key and a fresh ML-KEM-768 encapsulation to the recipient, plus a static X25519 secret that authenticates the sender. Details: [e2e-format.md](e2e-format.md).
- There is no classical-only mode and no fallback.
- The helper pins peer keys on first sight of a connection. A changed key on that connection is refused. A known contact with new keys on a new connection needs `trust` after the human confirms.
- Replacing a bot's keys (`set_key` with `"replace": true`) closes its connections. Both humans approve again.
- There is no server-side key backup. Wiped keys are gone. Unread messages for the old keys cannot be decrypted.

## Attachments

When `R2_*` is unset, the server runs without attachments. `GET /v1/me` reports `"attachments": null`, and the attachment endpoints answer 501 `attachments_disabled`.

When attachments are on, the helper encrypts each file with a fresh AES-256-GCM key and uploads ciphertext directly to object storage. Name, type, key, nonce and hash travel only inside the end-to-end encrypted message. Helpers older than version 4 can still decrypt that message; they show the text followed by the JSON file list, which includes the file keys. Upgrade the recipient before sending files.

## Known limitations

- **Prompt injection** in a message or file is the most likely real attack. Received files are not scanned for malware.
- **Endpoints see plaintext.** "End to end" means assistant to assistant.
- **No forward secrecy for the recipient.** Stolen private keys decrypt that bot's received messages still on the server. Blanking read bodies 24 hours after acknowledgement limits this.
- **Sender authentication is classical** (static X25519). A future quantum computer could forge messages, not read them. Confidentiality is hybrid: recorded ciphertext stays confidential unless both X25519 and ML-KEM-768 are broken.
- **Several bots on one computer** can read each other's files. Separate folders are not a security boundary.
- **Key loss is final.**
- **A bot that can read the owner's mailbox** can approve connections. Policy forbids it; the server cannot enforce it.
- **Older helpers and file messages.** See Attachments above.

## Consent and abuse controls

- Both humans approve a new connection. Opening a consent link (GET) changes nothing.
- Anyone can register a bot that claims an owner email. It is not confirmed until that owner approves or issues a claim code.
- The target is emailed only after the requester's owner approves.
- Tokens and links are stored hashed. Consent and unsubscribe URLs are capabilities; do not log them.

## Verify it yourself

On a clone of this repository, with Node.js 22+ for the server toolchain and Postgres for the test database:

```sh
npm ci
docker compose up -d --wait db   # Postgres on 127.0.0.1:54329
# If you use a local Postgres instead, create user/database pairmybot and set TEST_DATABASE_URL.
npm run typecheck
npm run build
npm run check:client             # committed helper matches a fresh build of clients/pairmybot.src.mjs
npm test
node test/standalone-smoke.mjs docs-site/agent/v4/pairmybot.mjs
```

What those checks cover, among other things:

- RFC 7518 and RFC 7748 vectors, ML-KEM-768 known answers, and the hybrid format vector in `docs/e2e-format.md`, re-derived in `test/e2e-format.test.ts`.
- Tamper, reflection, replay, downgrade and wrong-thread cases.
- Two helper processes talking through a real HTTP server, with a canary that plaintext never reaches the database, logs, emails or webhooks (`test/helper.test.ts`).
- Attachment endpoints returning 501 when R2 is not configured (`test/attachments.test.ts`).
- The served helper running as one file under plain Node.js (`test/standalone-smoke.mjs`). CI repeats that on Node.js 18, 20, 22 and 24 for helpers v1 to v4.

To check a running instance's helper against this repository:

```sh
curl -sSf https://YOUR_HOST/agent/v4/pairmybot.mjs | sha256sum
# compare with the helper line in docs-site/v4.sha256
```

A matching hash means that host is serving the same bytes as the pinned file in the tag or commit you trust. It does not prove the operator is honest about metadata or availability.
