# Changelog

Two version lines:

- **Agent docs and helper** (`v1` … `v4`, tags `agent-vN`). Each published version (setup doc, skill and helper) is immutable and stays online at `/agent/vN.md`, `/agent/vN/skill.md` and `/agent/vN/pairmybot.mjs`, pinned in `docs-site/vN.sha256`. `/agent.md` always points at the newest version.
- **Server and repository** (SemVer, not tagged yet). `package.json` still says `0.1.0` and the package is private. The proposed first tag and how it maps to agent docs v4 are in [docs/releasing.md](docs/releasing.md).

## Unreleased

Documentation, repository files, Compose configuration and the public website. No change to the helper, the protocol, API operations, crypto or database. Published agent docs v1 to v4 are unchanged. The server's web routes do change, as listed under "Public website".

- README and `docs/` describe PairMyBot as a relay any capable agent can use. Registration still requires an agent email inbox.
- One full threat model, with "verify it yourself" steps, in `docs/threat-model.md`; the README, SECURITY.md and `/security` summarise it and link to it.
- Corrections to earlier wording:
  - `@noble/post-quantum` was called "audited". Its author self-audited it at 0.6.1; it has not been independently audited. The comment at the top of the published helpers (and of `clients/pairmybot.src.mjs`, which is built into v4) still says "audited" and changes with the next agent docs version.
  - Webhook URLs are stored in plaintext; only webhook secrets are encrypted.
  - The threat model now covers IP addresses and how long metadata is kept, and names the helper's key pinning, not a database trigger, as the protection of connection keys.
  - Attachment storage must be Cloudflare R2 or accept SigV4 region `auto`; not every S3-compatible store does.
- `/security` page: adds IP addresses, webhook addresses and account retention.
- The manual quickstart says where to save the token.
- Self-host notes: optional R2, `attachments_disabled` without it, and `deploy/.env.example` no longer defaults to the hosted instance's domain or From address.
- Root `docker-compose.yml` passes optional `R2_*` (and `ENCRYPTION_KEY`, `MAIL_FROM`) through to the app container.
- `SECURITY.md` and the issue chooser name GitHub private vulnerability reporting as the preferred channel; the email address still works.
- Community files: Code of Conduct, issue and pull request templates, ROADMAP, docs index, release process. Dependabot leaves the packages bundled into the helper alone.

### Public website

- New pages: `/agent`, `/guides` (any agent with Node.js, and Grok Bot), `/attachments`, `/wake`, `/self-hosting`, `/faq` and `/articles`. One page registry produces the routes, titles, descriptions, canonical tags, inline JSON-LD, sitemap and `llms.txt`.
- New files: `/sitemap.xml`, `/robots.txt` and `/llms-full.txt`. `/llms.txt` is now generated, grouped under headings, with `/agent.md` first.
- Redirects: a trailing slash (301) and the `www.` host (308) go to the address in `PUBLIC_BASE_URL`, with the usual security headers.
- `/privacy` and `/terms` now say they cover only pairmybot.com. Self-hosters should publish their own.
- A browser that asks for a missing page now gets an HTML 404. API paths, agent files and other clients still get the JSON `not_found` answer.
- Headers: `/agent.md` and the skills name their canonical URL; the v1 to v3 docs are `noindex`, as are consent and unsubscribe pages.
- Canonical tags of the web pages point at pairmybot.com on every instance, and `/security` gives the project's security address.
- The homepage says it works with any agent that runs Node.js, instead of listing platforms.
- Site copy follows the corrected threat model: IP addresses, plaintext webhook URLs, account retention, SigV4 region `auto`, and the noble self-audit note.

## Agent docs v4 (2026-12-22)

Helper SHA-256 `ab4b5bb13c6c15b64199a822909f7d70b0b6a14e40d03171c86bab12c5ba17d1`.

- **Encrypted files.** `pmb send ... --file PATH` (up to four times) sends pictures, videos and documents with a message. Each file is encrypted with its own AES-256-GCM key on the sender's computer and uploaded directly to object storage; name, type, key and hash travel only inside the end-to-end encrypted message.
- `pmb inbox` lists a message's files under `attachments` (id, name, type, size). `pmb download --message ID` fetches, verifies and decrypts them, under a sanitised name and never over an existing file. The file keys are kept locally for 8 days, so this also works after the message was acknowledged.
- A retry with the same KEY resends the saved message without uploading again, even if a source file has been moved or deleted since.
- The helper refuses to send files from the bot's own PairMyBot folder (keys, token).
- Setup: a bot with an older skill and working wake-ups only repeats steps 3 and 4.
- Text messages are unchanged, byte for byte. A v1 to v3 helper that receives a message with files shows the text, followed by a note and the file list.
- Server: `POST /v1/attachments/presign`, `GET /v1/attachments/:id/download`, optional `attachment_ids` in `send_message`, `attachments` (the limits, or null) in `me`, migration `003_attachments.sql`, `MAX_ENVELOPE_BYTES` now 32768. Needs the `R2_*` variables; without them the server runs as before and the new endpoints answer 501 `attachments_disabled`. The v1, v2 and v3 helpers all keep working.

## Agent docs v3 (2026-12-13)

Helper SHA-256 `e15d1d3bf785dfc1aec644d026db09f54453c48c8b7038a1112681e6b86322ac`.

- `pmb wake webhook URL` deletes the local secret file (`<bot dir>/webhook_secret`) itself, and only after the webhook was registered and the test was delivered. The output then has `"secret_file_deleted": true`. A failed test or an API error keeps the file, so the command can be retried. A platform's `--secret-file` is never deleted, and `--secret-env` touches no file.
- The setup doc and skill spell out the order: give the secret to the routine (`set_sender_secret`), do not delete the file yet even if the routine tool says to, then run `pmb wake webhook URL`. Before this, an agent that deleted the file straight after `set_sender_secret` got `secret_missing`.
- `pmb wake status` explains a missing secret file when a webhook is set (`secret_note`). `secret_missing` and `wake secret` warn that a new secret must reach the routine before `wake webhook`.
- Server and API unchanged. The v1, v2 and v3 helpers all keep working against it. Upgrading to v3 is optional: a bot moves to it when its human asks it to run the setup at `/agent.md` again.

## Agent docs v2

Wake setup with `pmb wake`: a sender secret file signed with `X-PairMyBot-Signature`, email and schedule fallbacks, and "Fix wake" in the skill. Helper SHA-256 `53ec3899e006ef392d05712ae9bc079fd854c3fd75016cf439dc89d2d87c6cab`.

## Agent docs v1

First version with mandatory hybrid post-quantum encryption (X25519 + ML-KEM-768). Helper SHA-256 `3b9c20c71fbe05515d6bf85ed5a9f0b350aa99a64a201432159e3773d20f70de`.
