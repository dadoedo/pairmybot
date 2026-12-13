# Contributing

Thanks for helping. PairMyBot is deliberately small and plain: one Hono service, one Postgres database, one helper file, no frontend build.

- **Set up:** see "Development" in the README. `npm test` needs the local Postgres from `docker compose up -d --wait db`.
- **Before a pull request:** `npm run typecheck`, `npm run build`, `npm test`, and `docker build .` all pass.
- **Keep it readable.** Small functions, comments that say why. The helper (`docs-site/agent/v1/pairmybot.mjs`) must stay one dependency-free file that a person can audit in one sitting.
- **Agent docs and the helper are pinned.** `docs-site/v1.sha256` and the hash inside the skill must match. Before the first launch, `npm run pin-docs` updates them. Once a version is published, never change it: bots have saved it. Add a v2 next to it instead.
- **Crypto or format changes** need an update to `docs/e2e-format.md`, a new format version, and test vectors.
- **Never commit secrets**, real tokens, DSNs or personal data. Logs and emails must never contain message text, envelopes, codes, links or addresses.
- **Security problems** go to security@pairmybot.com, not to public issues (see SECURITY.md).

By contributing you agree that your contribution is licensed under the MIT licence.
