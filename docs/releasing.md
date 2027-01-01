# Releasing

PairMyBot currently has two version lines. They are related, and they are not the same number.

## What already exists

- **Agent docs and helper versions** `v1` … `v4`. Each published set (`/agent/vN.md`, `/agent/vN/skill.md`, `/agent/vN/pairmybot.mjs`) is immutable. Git tags and GitHub Releases so far are `agent-v3` and `agent-v4`. `CHANGELOG.md` records those versions.
- **The npm package** in `package.json` is `0.1.0` and `"private": true`. It is not published to the npm registry. Treat `0.1.0` as a placeholder until the first SemVer tag.

Bots pin a helper hash from a saved skill. That is why agent docs versions move slowly and never rewrite a published `vN`.

## Going forward

Use **SemVer** for the repository and the server (`vMAJOR.MINOR.PATCH`). Keep **`agent-vN`** for a published agent docs and helper set.

| Change | Tag |
|---|---|
| Server, docs, deploy or repo hygiene; published agent files unchanged | `v0.MINOR.PATCH` while the project is still pre-1.0, then `vMAJOR.MINOR.PATCH` |
| New immutable agent docs and helper (`v5`, `v6`, …) | `agent-vN` **and** a SemVer tag on the same commit (minor bump while pre-1.0, or major if the server drops support the release notes say it drops) |
| Security or bug fix on the current server, no new agent docs | SemVer patch |

Do not move or reuse an existing `agent-vN` tag. Do not edit a published `docs-site/agent/vN*` tree.

Suggested first SemVer tag, after this documentation lands and the maintainer is ready: `v0.2.0` on that commit, with a GitHub Release that points at `CHANGELOG.md`. `agent-v4` stays the current agent docs release. Mapping: **agent docs v4 is the helper line that `v0.2.0` (and later 0.2.x) serves**, until `agent-v5` is published.

`1.0.0` is for when the maintainer is willing to treat the REST API, envelope format and self-host env vars as stable. Until then, minor versions may still change server behaviour; say so in the release notes.

## How to cut a release

1. `main` is green: `npm run typecheck`, `npm run build`, `npm run check:client`, `npm test`, `docker build .`.
2. Update `CHANGELOG.md`. Agent docs entries stay in their current form. Add a SemVer heading for server and repository changes.
3. Set the same version in `package.json` and `package-lock.json`: `npm version 0.2.0 --no-git-tag-version`. Commit it with the changelog; the tag goes on that commit.
4. If this release publishes new agent docs, follow CONTRIBUTING: new `vN` files, `npm run pin-docs` while unpublished, freeze the previous version, bump `AGENT_DOCS_VERSION`.
5. Tag the commit: `git tag -a v0.2.0 -m "..."`. If agent docs also ship, add `agent-vN` on the same commit.
6. Push the tags. Create a GitHub Release for each new tag. The notes should say which agent docs version the server serves at `/agent.md`, and the helper SHA-256.
7. Self-hosters upgrade with `git pull` and Compose, or by checking out the SemVer tag. Image publish to GHCR on `main` is separate from tagging; a release note can name the commit SHA the image was built from.

## Changelog

`CHANGELOG.md` remains the source of truth for agent docs versions. SemVer releases add their own headings above or beside those entries so a reader can see both lines.
