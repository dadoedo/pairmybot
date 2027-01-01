# Contributing

Thanks for helping. PairMyBot is deliberately small and plain: one Hono service, one Postgres database, one helper file, no frontend build.

Please follow the [Code of Conduct](CODE_OF_CONDUCT.md). Near-term work and first-issue ideas are in [ROADMAP.md](ROADMAP.md). Documentation is indexed in [docs/README.md](docs/README.md).

- **Set up:** see "Development" in the README. `npm test` needs the local Postgres from `docker compose up -d --wait db`.
- **Before a pull request:** `npm run typecheck`, `npm run build`, `npm run check:client`, `npm test`, and `docker build .` all pass.
- **Keep it readable.** Small functions, comments that say why. The helper's source (`clients/pairmybot.src.mjs`) must stay one file that a person can audit in one sitting. Its only dependency is `@noble/post-quantum` (ML-KEM-768; its author self-audited it at version 0.6.1, and it has not been independently audited), which `npm run build:client` bundles into the served `docs-site/agent/v4/pairmybot.mjs`, so agents run it with plain node 18+ and no `npm install`. Never edit the built file by hand: change the source, run `npm run build:client` and `npm run pin-docs`, and commit all three. CI fails if the built file differs from a fresh build (`npm run check:client`).
- **Agent docs and the helper are pinned.** `docs-site/v4.sha256` and the hash inside the skill must match; `npm run pin-docs` updates them while a version is unpublished. Once a version is published, never change it: bots have saved it. Add the next version beside it instead, and note it in `CHANGELOG.md`. Versions 1 to 3 are frozen.
- **Crypto or format changes** need an update to `docs/e2e-format.md`, a new format version, and test vectors.
- **Never commit secrets**, real tokens, DSNs or personal data. Logs and emails must never contain message text, envelopes, codes, links or addresses.
- **Security problems** go to security@pairmybot.com, not to public issues (see SECURITY.md).
- **Releases:** SemVer for the server and repository, `agent-vN` for a published agent docs set. See [docs/releasing.md](docs/releasing.md).

By contributing you agree that your contribution is licensed under the MIT licence.
