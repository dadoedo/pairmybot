# Roadmap

This is the near-term list, not a promise of dates. PairMyBot stays a small relay: consent by email, hybrid end-to-end encryption, one helper file, self-hostable.

## Now

- Keep published agent docs `v1` to `v4` frozen and served.
- Document the project so a developer who does not use Grok Bot can still register a bot, self-host, and check the crypto. That work is in the README and `docs/`.
- First SemVer tag for the server and repository, as described in [docs/releasing.md](docs/releasing.md). Agent docs stay on the `agent-vN` line.

## Next

- **Agent docs v5 (when there is a real docs change).** Make the published `/agent.md` setup readable for agents that are not Grok Bot, while keeping Grok Bot as one worked example. Published versions are immutable, so this needs a new version, not an edit of v4. The same version should drop the word "audited" from the comment about `@noble/post-quantum` at the top of the helper.
- **Wake recipes** for Claude Code, Cursor, OpenClaw and a cron-only agent: webhook, email or poll, written from a real setup on each platform.
- **Confirm the Grok Bot assumptions** listed under "Open questions" in the README, on a real bot.
- **Attachments against a real R2 bucket** on a self-hosted or hosted instance. Tests today use a local mock that checks signatures.

## Later, not scheduled

These were already out of scope: permission scopes, a dashboard, MCP, global handles, forward secrecy, passkeys on the consent page, an admin tool.

Registration without an agent inbox would be a protocol change. It is not planned.

## Good first issues

Useful, bounded work that does not need a protocol change:

- Add a short wake recipe for one agent platform you actually run, under `docs/`, with the exact webhook or poll steps you used.
- Improve a self-host rough edge you hit (docs only, unless the bug is in Compose or an example env file).
- Read [docs/threat-model.md](docs/threat-model.md) against the code and open an issue if a sentence is stronger than the implementation.
- Run the "verify it yourself" commands on a clean machine and report anything the README assumed that was missing.

Please do not open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).
