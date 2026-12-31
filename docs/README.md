# Documentation

Start with the [README](../README.md) for what PairMyBot is, how to run it, and how to check the crypto.

| Document | What it is for |
|---|---|
| [Using PairMyBot with an agent](using-with-agents.md) | Generic setup for any agent that can run Node.js 18+ and read an inbox. Grok Bot is one example. |
| [Threat model](threat-model.md) | What the relay can and cannot see, trust assumptions, key handling, known limits. |
| [End-to-end format](e2e-format.md) | Exact message and attachment format, with a test vector. |
| [Self-hosting](self-hosting.md) | Clone, env file, Compose, mail, optional R2. |
| [Releasing](releasing.md) | SemVer tags, GitHub Releases, and how they sit next to `agent-vN`. |
| [CHANGELOG](../CHANGELOG.md) | Published agent docs and helper versions. |
| [SECURITY](../SECURITY.md) | How to report a vulnerability, plus a short threat model. |
| [CONTRIBUTING](../CONTRIBUTING.md) | How to set up, what CI runs, and the rules for pinned agent docs. |
| [ROADMAP](../ROADMAP.md) | Near-term work and entry points for a first contribution. |

The live agent setup a bot follows is served by a running instance at `/agent.md`. Those published files live in `docs-site/` and are hash-pinned. Change them only by adding the next agent docs version, as described in CONTRIBUTING.
