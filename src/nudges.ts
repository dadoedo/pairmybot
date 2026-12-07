import type { Config } from "./config.js";
import { logError, type Ctx } from "./context.js";
import { decrypt, encrypt } from "./crypto.js";
import type { Q } from "./db.js";
import { isSuppressed, sendWakeEmail } from "./emails.js";
import { ApiError } from "./errors.js";
import { HOUR, hit } from "./limits.js";
import type { BotRow, WakeResult } from "./model.js";
import { buildNudge, isAllowedWebhookUrl, type WebhookAuth } from "./webhook.js";

/** Queues a wake-up. If one is already pending they collapse into one; bots without a wake method are skipped. */
export async function enqueueNudge(cfg: Config, q: Q, botId: string): Promise<void> {
  await q`
    insert into nudges (bot_id, next_attempt_at)
    select id, greatest(now(), coalesce(last_nudge_at, '-infinity') + make_interval(secs =>
      case when webhook_url is not null then ${cfg.webhookNudgeIntervalSeconds}::int else ${cfg.emailNudgeIntervalSeconds}::int end))
    from bots where id = ${botId} and status = 'active' and (webhook_url is not null or email_wake)
    on conflict (bot_id) do update set seq = nudges.seq + 1`;
}

interface Claimed { bot_id: string; seq: number; attempts: number }

export async function processNudges(ctx: Ctx): Promise<number> {
  const claimed = await ctx.sql<Claimed[]>`
    update nudges set locked_until = now() + interval '60 seconds'
    where bot_id in (
      select bot_id from nudges where next_attempt_at <= now() and (locked_until is null or locked_until < now())
      order by next_attempt_at limit 20 for update skip locked)
    returning bot_id, seq, attempts`;
  await Promise.all(claimed.map((n) => deliver(ctx, n).catch((err) => logError("nudge", err))));
  return claimed.length;
}

interface WakeTarget {
  id: string;
  agent_email: string;
  status: string;
  webhook_url: string | null;
  webhook_secret_enc: string | null;
  webhook_auth: WebhookAuth;
  email_wake: boolean;
}

/** One real wake attempt, by webhook if set, else by email. Logs and stores the outcome. Null if the bot can't be woken. */
async function attemptWake(ctx: Ctx, botId: string, attempt: number | "test"): Promise<WakeResult | null> {
  const { cfg, sql } = ctx;
  const [bot] = await sql<WakeTarget[]>`
    select id, agent_email, status, webhook_url, webhook_secret_enc, webhook_auth, email_wake from bots where id = ${botId}`;
  if (!bot || bot.status !== "active") return null;
  const useWebhook = Boolean(bot.webhook_url && bot.webhook_secret_enc);
  if (!useWebhook && (!bot.email_wake || (await isSuppressed(sql, bot.agent_email)))) return null;

  const result: WakeResult = { channel: useWebhook ? "webhook" : "email", ok: false, http_status: null, at: "" };
  let error: string | undefined;
  try {
    if (useWebhook) {
      const secret = decrypt(cfg.encryptionKey, bot.webhook_secret_enc!);
      result.http_status = await ctx.webhooks.send(buildNudge(bot.webhook_url!, secret, bot.webhook_auth));
      result.ok = result.http_status >= 200 && result.http_status < 300;
    } else {
      await sendWakeEmail(ctx, bot.agent_email);
      result.ok = true;
    }
  } catch (err) {
    // Only the error's code or class: messages could contain the URL.
    error = (err as { code?: unknown }).code?.toString() ?? (err as Error).name;
  }
  result.at = new Date().toISOString();
  console.log(JSON.stringify({ level: "info", event: "wake", bot_id: bot.id, channel: result.channel, status: result.http_status, ok: result.ok, attempt, error }));
  await sql`update bots set last_wake = ${sql.json({ ...result })}, last_nudge_at = ${result.ok ? sql`now()` : sql`last_nudge_at`} where id = ${bot.id}`;
  return result;
}

async function deliver(ctx: Ctx, n: Claimed): Promise<void> {
  const { cfg, sql } = ctx;
  const attempts = n.attempts + 1;
  const result = await attemptWake(ctx, n.bot_id, attempts);
  if (!result || (!result.ok && attempts >= cfg.nudgeMaxAttempts)) {
    await sql`delete from nudges where bot_id = ${n.bot_id}`;
    return;
  }
  if (!result.ok) {
    const delay = Math.min(3600, 30 * 2 ** (attempts - 1));
    await sql`update nudges set attempts = ${attempts}, locked_until = null, next_attempt_at = now() + make_interval(secs => ${delay})
      where bot_id = ${n.bot_id}`;
    return;
  }
  const done = await sql`delete from nudges where bot_id = ${n.bot_id} and seq = ${n.seq}`;
  if (done.count) return;
  // Something new arrived while sending: keep one follow-up nudge, after the minimum interval.
  const interval = result.channel === "webhook" ? cfg.webhookNudgeIntervalSeconds : cfg.emailNudgeIntervalSeconds;
  await sql`update nudges set attempts = 0, locked_until = null, next_attempt_at = now() + make_interval(secs => ${interval})
    where bot_id = ${n.bot_id}`;
}

const retryNow = (q: Q, botId: string) => q`update nudges set attempts = 0, next_attempt_at = now() where bot_id = ${botId}`;

export async function setWebhook(ctx: Ctx, bot: BotRow, input: { webhook_url: string | null; webhook_secret?: string; webhook_auth: WebhookAuth }) {
  if (input.webhook_url === null) {
    await ctx.sql`update bots set webhook_url = null, webhook_secret_enc = null, last_wake = null where id = ${bot.id}`;
    return { wake: { webhook: false, email: bot.email_wake } };
  }
  if (!input.webhook_secret) throw new ApiError("invalid_request", { fields: ["webhook_secret"] });
  if (!isAllowedWebhookUrl(input.webhook_url, ctx.cfg.allowInsecureWebhooks)) throw new ApiError("webhook_url_not_allowed");
  await ctx.sql`update bots set webhook_url = ${input.webhook_url}, webhook_auth = ${input.webhook_auth}, last_wake = null,
    webhook_secret_enc = ${encrypt(ctx.cfg.encryptionKey, input.webhook_secret)} where id = ${bot.id} and status = 'active'`;
  await retryNow(ctx.sql, bot.id);
  return { wake: { webhook: true, email: bot.email_wake } };
}

export async function setEmailWake(ctx: Ctx, bot: BotRow, input: { enabled: boolean }) {
  await ctx.sql`update bots set email_wake = ${input.enabled} where id = ${bot.id} and status = 'active'`;
  await retryNow(ctx.sql, bot.id);
  return { wake: { webhook: bot.webhook_url !== null, email: input.enabled } };
}

/** Delivers right away, bypassing the queue, so the bot sees what the receiver answered. */
export async function testWake(ctx: Ctx, bot: BotRow) {
  if (!bot.webhook_url && !bot.email_wake) throw new ApiError("no_wake_configured");
  await hit(ctx.sql, `wake-test:${bot.id}`, ctx.cfg.limits.wakeTestsPerBotPerHour, HOUR);
  const result = await attemptWake(ctx, bot.id, "test");
  if (!result) throw new ApiError("no_wake_configured");
  return { channel: result.channel, delivered: result.ok, http_status: result.http_status };
}
