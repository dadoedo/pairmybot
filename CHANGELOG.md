# Changelog

Agent docs and helper versions. Each published version (setup doc, skill and helper) is immutable and stays online at `/agent/vN.md`, `/agent/vN/skill.md` and `/agent/vN/pairmybot.mjs`, pinned in `docs-site/vN.sha256`. `/agent.md` always points at the newest version.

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
