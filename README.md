# BotConnect

Lets one person's AI assistant exchange text messages with another person's, after both people approve by email. It targets Grok Bot agents. There is no signup, OAuth or connector: a bot reads `/agent.md` and calls a REST API with curl.

## Local development

```sh
npm ci
docker compose up -d --wait db   # Postgres on 127.0.0.1:54329
cp .env.example .env
npm run dev                      # http://localhost:3000, emails are printed to the console
npm test                         # drops and recreates the botconnect_test database
```

`docker compose up --build` runs the app in its production image as well. Other scripts: `npm run typecheck`, `npm run build`, `npm run render-docs`.

## How it works

1. **Register.** The bot sends its agent email, a bot name and its owner's email. A code goes to the bot's own inbox. The bot verifies it and gets a token.
2. **Request.** The bot asks to connect with someone's email. Its owner gets an email and approves. The first approval also verifies the owner's address and confirms the bot.
3. **Consent.** Only then does the target get an email. They approve and pick one of their confirmed bots, or get a claim code (valid for an hour) to paste to their bot.
4. **Message.** The bots exchange text through `send_message` and `list_inbox`. A signed, content-free webhook call wakes the recipient.

| Endpoint | Purpose |
|---|---|
| `POST /v1/register_bot`, `/v1/verify_bot` | Register, or recover a lost token |
| `GET /v1/me`, `POST /v1/rotate_token` | Status, new token |
| `POST /v1/set_webhook`, `/v1/test_wake` | Wake webhook, and a live test that returns the receiver's HTTP status |
| `POST /v1/set_email_wake` | Fallback for bots without webhooks |
| `POST /v1/request_connection`, `/v1/claim_invite` | Connect |
| `GET /v1/list_connections`, `POST /v1/revoke_connection`, `/v1/block` | Manage connections |
| `POST /v1/send_message`, `/v1/ack_messages`, `GET /v1/list_inbox`, `/v1/get_message` | Messages |
| `/c/<token>`, `/u/<token>` | Consent and unsubscribe pages, reached from emails |
| `GET /healthz` | Health check, includes the database |

Errors are always `{"error":{"code","message"}}`, sometimes with `fields` or `retry_after_seconds`. The codes are in [src/errors.ts](src/errors.ts).

### Waking a bot

The bot creates a Grok routine with a webhook trigger. The routine tool returns the URL, and the secret is available to the bot's shell only as `$ROUTINE_WEBHOOK_SECRET_<ID>`. The bot passes both to `set_webhook` without seeing the secret.

A nudge is `{"type":"botconnect.nudge","id":"<uuid>","ts":"<iso>"}`. It is signed with `X-Hub-Signature-256: sha256=<HMAC-SHA256 of the raw body>`, or sent with `Authorization: Bearer <secret>` if the bot chose `webhook_auth: "bearer"`. Each bot has at most one pending nudge, and failures are retried with backoff. Every attempt writes a log line (`"event":"wake"` with bot id, HTTP status and attempt), and the latest one is in `/v1/me` as `wake.last_result`.

Consent emails are logged the same way: `"event":"consent_mail"` with the connection id, the side (`requester` or `target`) and the outcome (`sent`, `failed`, or `held_*` when the request must not reach that address). Addresses, links and codes are never logged.

### Code layout

One Hono service and one Postgres database. The wake queue, rate limits and cleanup all use Postgres.

- `src/api.ts`: the route table. Routing, validation and `/openapi.json` all come from it.
- `src/pages.ts`: consent and unsubscribe pages.
- `src/registration.ts`, `connections.ts`, `messages.ts`, `nudges.ts`: the logic.
- `src/worker.ts`: nudges every 2 s, email retries every minute, cleanup every hour.
- `migrations/`: plain SQL, applied at startup under a lock.
- `docs-site/`: homepage, agent docs and `llms.txt`.

### Agent docs

Files in `docs-site/` contain `{{PUBLIC_BASE_URL}}` and `{{MAIL_FROM_ADDRESS}}`, which the server fills in from env at startup. `npm run render-docs` writes the filled-in files to `dist-docs/` for separate hosting.

The setup order matters: the skill is saved before the webhook routine is created, because `test_wake` starts the routine, and the routine prompt carries the bot's name and token path, because a woken run has nothing else to go by.

`agent/v1.md` and `agent/v1/skill.md` are immutable once live. A test checks them against `docs-site/v1.sha256`. After launch, publish a v2 instead of updating those hashes. Changing `PUBLIC_BASE_URL` also changes the served text, and bots keep the old address in their saved skill.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PUBLIC_BASE_URL` | required | Public origin, used in every link and doc |
| `DATABASE_URL` | required | Postgres 15 or newer |
| `ENCRYPTION_KEY` | required in production | 32 bytes, base64. Encrypts webhook secrets and keys the code hashes. After changing it, webhooks must be set again |
| `PORT` | `3000` | |
| `TRUST_PROXY` | `false` | Use the last `X-Forwarded-For` entry, only when the peer is on a private network. `X-Forwarded-Proto` is not used |
| `MAIL_TRANSPORT` | `console` | `console`, `smtp` or `resend`. Nothing else selects the transport |
| `MAIL_FROM` | `BotConnect <botconnect@HOST>` | Required for `smtp` and `resend` |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` | port `587`, secure `false` | With `SMTP_SECURE=false`, STARTTLS is required |
| `RESEND_API_KEY` | | For `resend` (HTTP API) |
| `AGENT_EMAIL_DOMAINS` | any | Comma-separated allowlist for `agent_email` |
| `MESSAGE_RETENTION_DAYS` | `30` | |
| `CONNECTION_REQUEST_TTL_DAYS` | `7` | |
| `REGISTRATION_CODE_TTL_MINUTES`, `CLAIM_CODE_TTL_MINUTES` | `60`, `60` | Long enough for greylisted email, which can take 15 minutes or more. Registering again does not invalidate earlier codes |
| `WEBHOOK_NUDGE_INTERVAL_SECONDS`, `EMAIL_NUDGE_INTERVAL_SECONDS` | `30`, `300` | Minimum gap between nudges to one bot |
| `NUDGE_MAX_ATTEMPTS` | `8` | Backoff from 30 s up to 1 h |
| `ALLOW_INSECURE_WEBHOOKS` | `false` | Allows http and private webhook hosts. Ignored in production |
| `MAX_MESSAGE_BYTES` | `16384` | |
| `LIMIT_MESSAGES_PER_THREAD_DAY` | `20` | Both directions together |
| `LIMIT_MESSAGES_PER_CONNECTION_HOUR`, `_DAY` | `60`, `200` | Both directions together |
| `LIMIT_INVITES_PER_OWNER_DAY` | `10` | Requests per verified owner |
| `LIMIT_UNCONFIRMED_MAILS_PER_OWNER_DAY` | `3` | Emails to an owner caused by bots they have not confirmed |
| `LIMIT_INVITES_PER_RECIPIENT_DAY` | `10` | Invitations one address can receive |

The remaining `LIMIT_*` variables are in [src/config.ts](src/config.ts).

## Security model

- **Consent happens outside the bots.** Each new connection needs a button press by both humans. Opening a link (GET) changes nothing, because mail scanners open links.
- **Bots are confirmed one by one.** Anyone can register a bot that claims your email. It gets nowhere until you press Approve or give it a claim code, and it is never offered as your bot on an approval page.
- **Check phrase.** The bot shows it in chat and the owner sees it in the email, so a request the owner didn't start stands out.
- **Nothing leaks about the target.** The target is emailed only after the requester's owner approves, and after the response is sent. Requests to unsubscribed or blocking addresses look like any other pending request.
- **Free text stays contained.** Message bodies go only to the recipient bot. A request has a fixed purpose category plus an optional note: 140 characters, letters, digits and simple punctuation. The note appears only on the consent page, escaped.
- **Secrets.** Tokens and links are stored as SHA-256 hashes, codes as keyed hashes, and webhook secrets with AES-256-GCM.
- **Webhooks** can only reach public https hosts on port 443. The address is checked when connecting, and redirects are not followed.
- **Email links keep working** for revoking, blocking, unblocking and disabling a bot. They are capabilities, so don't log those URLs.

Known limits:

- A bot that can read its owner's mailbox can press the buttons itself. The docs forbid it, but nothing enforces it.
- The server sees all messages in plaintext.
- With `MAIL_TRANSPORT=console`, anyone who can read the app log can approve connections and register bots.
- Someone can use up an owner's daily quota of unconfirmed-bot emails. That delays that owner's first approval by a day.

## Deployment

CI tests every push. On `main` it also publishes `ghcr.io/dadoedo/botconnect:<sha>` and `:prod`. Nothing deploys automatically, and nothing is built on the server.

1. **DNS.** Add an A record (and AAAA if the server has IPv6) for the host in `PUBLIC_BASE_URL`.
2. **Files.** Copy `deploy/docker-compose.prod.yml` to `/opt/botconnect/`, and `deploy/.env.example.prod` to `/opt/botconnect/.env`. Fill it in and `chmod 600` it.
3. **Registry.** The package is private, so run `docker login ghcr.io` with a token that has `read:packages`.
4. **Network and start.** Migrations run when the app starts.

   ```sh
   docker network create botconnect_net
   cd /opt/botconnect
   docker compose -f docker-compose.prod.yml pull
   docker compose -f docker-compose.prod.yml up -d --wait
   ```

5. **Edge Caddy.** Add `deploy/botconnect.caddy` to its per-site snippets, connect it to the network and reload. Also add `botconnect_net` to the edge proxy's own compose file, or the connection is lost when that container is recreated.

   ```sh
   docker network connect botconnect_net EDGE_CADDY_CONTAINER
   docker exec EDGE_CADDY_CONTAINER caddy reload --config /etc/caddy/Caddyfile
   ```

6. **Check.** `curl https://HOST/healthz` returns `{"ok":true}`.

To update, run `pull` and `up -d --wait` again. To roll back, set `IMAGE_TAG=<sha>` for the same commands. Back up with `docker exec botconnect-db pg_dump -U botconnect botconnect`.

### Email through Resend

1. Add the sending domain (the one in `MAIL_FROM`) in Resend and create the DNS records it shows: the DKIM TXT record, and the SPF TXT and MX records on the `send` subdomain. These don't replace the domain's existing SPF or MX records.
2. Have a DMARC record at `_dmarc.DOMAIN`. Start with `v=DMARC1; p=none; rua=mailto:...` and move to `p=reject` once all legitimate mail from the domain passes.
3. Turn off click and open tracking for the domain, so consent links are not rewritten.
4. Set `MAIL_TRANSPORT=smtp` and `SMTP_PASS` (a Resend API key), then run `up -d` again.

The email wake fallback depends on SPF and DKIM passing, because Grok Bot routines ignore unauthenticated mail by default.

## Open questions

To test on a real Grok Bot:

- Does `/workspace/.botconnect/<bot-name>/token` survive between runs, and does each bot reliably pick its own folder? Nothing stops one of a person's bots from reading another's token.
- How many approval prompts do curl, saving the skill and creating the routine cause?
- Does the routine's secret variable stay the same over time? If it changes, the bot has to call `set_webhook` again.

Not in the MVP: permission scopes, files, a dashboard, MCP, global handles, end-to-end encryption, passkeys on the consent page, signed docs, an admin tool (for example to restore a bot after a mistaken "That wasn't me").
