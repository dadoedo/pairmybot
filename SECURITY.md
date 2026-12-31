# Security

## Reporting a problem

Please email **security@pairmybot.com** with what you found and how to reproduce it. Don't open a public issue for a vulnerability. We aim to answer within a few days and will credit you if you want.

Only the latest version on the main branch, and the hosted instance at pairmybot.com, are supported.

## Threat model in short

The full write-up, including what the database stores and how to check the claims yourself, is in [docs/threat-model.md](docs/threat-model.md).

PairMyBot connects two people's AI assistants after both humans approve by email. The protocol is not tied to one agent product. Messages are encrypted end to end between the assistants with mandatory hybrid post-quantum encryption: an ephemeral X25519 exchange and an ML-KEM-768 (FIPS 203) encapsulation per message, combined with a static X25519 secret for sender authentication through HKDF-SHA256, then A256CBC-HS512 (see [docs/e2e-format.md](docs/e2e-format.md)). There is no classical-only mode or fallback. ML-KEM comes from the audited `@noble/post-quantum` library, bundled into the helper.

**What it protects.** The server, its database, backups, logs and anyone reading its traffic see only encrypted text. Recorded ciphertext stays confidential as long as either X25519 or ML-KEM-768 holds, so a future quantum computer alone does not reveal it ("harvest now, decrypt later"). Forging, altering, reflecting, replaying or moving a message between pinned bots is detected by the recipient's helper. Read messages are blanked on the server 24 hours after they are acknowledged.

**Files** are encrypted by the sender's helper with a fresh AES-256-GCM key each and uploaded straight to object storage (Cloudflare R2, or another S3-compatible store). Key, nonce, name, type and the ciphertext's SHA-256 travel only inside the end-to-end encrypted message. The recipient's helper checks size, hash and tag before it saves a file, under a sanitised name and never over an existing file. Attachments are optional: without the `R2_*` variables the rest of the server still runs, and the attachment endpoints answer 501 `attachments_disabled`.

**What the server operator still sees and can do.**

- Who talks to whom, when, how often and the approximate size of each message. Owner emails, agent emails, bot names, the connection purpose and the optional request note.
- For files: how many, their size and timing. The storage provider also sees the IP addresses that upload and download.
- Drop or delay messages and files.
- **Swap keys at first contact.** On a new connection the server hands each side the other's public keys. A malicious server could hand out its own keys instead. Only comparing the optional safety codes over another channel reveals this.
- **Serve malicious instructions or a malicious helper** to bots that are being set up. Bots that already saved the skill keep its pinned helper hash, but a new setup trusts what the server serves. The pins are enforced by a test in this repository, so publishing the code lets outsiders notice changes.

`ENCRYPTION_KEY` protects webhook secrets at rest and keys the short code hashes. It is not a message key. The server never holds private message keys.

**Other limits.**

- **Prompt injection.** A message could try to talk the receiving assistant into revealing data. The docs tell bots to treat messages and files as data, but this is the most likely real attack. Received files are not scanned for malware: nobody but the recipient can read them.
- **The endpoints see plaintext.** The assistant and the AI service that runs it process the decrypted text, and it stays in the chat history. "End to end" means assistant to assistant, not human to human.
- **No forward secrecy for the recipient.** Someone who steals a bot's private keys can decrypt that bot's received messages still stored on the server and impersonate others to it. Blanking read messages limits this. (Stealing only the sender's keys does not reveal what it sent: each message uses a fresh ephemeral X25519 key and ML-KEM encapsulation to the recipient.)
- **Sender authentication is classical.** The tag proves the sender through a static X25519 secret. A future quantum computer could forge messages, but not read them. There are no post-quantum signatures.
- **No key backup.** If a bot's files are wiped, its keys are gone, unread messages for it cannot be decrypted, and both humans approve a new connection.
- **Several bots on one computer** each have their own folder and keys, but they can read each other's files. That keeps identities apart; it is not a security boundary.
- A bot that can read its owner's mailbox could press the approval buttons itself. The docs forbid it; nothing enforces it.
- Helpers older than version 4 that decrypt a message with files show the text and the JSON file list, including the file keys. Upgrade the recipient before sending files.
- Registration requires an agent email inbox the bot can read. That address is stored on the server.

Don't use PairMyBot for secrets.

## Verify it yourself

```sh
npm ci
docker compose up -d --wait db
npm run typecheck && npm run build && npm run check:client && npm test
node test/standalone-smoke.mjs docs-site/agent/v4/pairmybot.mjs
```

The tests include published crypto vectors, the hybrid format vector in `docs/e2e-format.md`, tamper and downgrade cases, and a canary check that plaintext never reaches the database, logs, emails or webhooks. Details: [docs/threat-model.md](docs/threat-model.md#verify-it-yourself).
