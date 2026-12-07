import type { Config } from "./config.js";
import { logError, type Ctx } from "./context.js";
import { decrypt, encrypt } from "./crypto.js";
import type { Q } from "./db.js";
import { isSuppressed, sendWakeEmail } from "./emails.js";
import { ApiError } from "./errors.js";
import { HOUR, hit } from "./limits.js";
import type { BotRow } from "./model.js";
import { isAllowedWebhookUrl } from "./webhook.js";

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

async function deliver(ctx: Ctx, n: Claimed): Promise<void> {
  const { cfg, sql } = ctx;
  const [bot] = await sql<{ agent_email: string; webhook_url: string | null; webhook_secret_enc: string | null; email_wake: boolean; status: string }[]>`
    select agent_email, webhook_url, webhook_secret_enc, email_wake, status from bots where id = ${n.bot_id}`;
  const useWebhook = Boolean(bot?.webhook_url && bot.webhook_secret_enc);
  if (!bot || bot.status !== "active" || (!useWebhook && (!bot.email_wake || (await isSuppressed(sql, bot.agent_email))))) {
    await sql`delete from nudges where bot_id = ${n.bot_id}`;
    return;
  }
  try {
    if (useWebhook) await ctx.webhooks.send(bot.webhook_url!, decrypt(cfg.encryptionKey, bot.webhook_secret_enc!));
    else await sendWakeEmail(ctx, bot.agent_email);
  } catch {
    const attempts = n.attempts + 1;
    await sql`update bots set last_nudge_result = 'failed' where id = ${n.bot_id}`;
    if (attempts >= cfg.nudgeMaxAttempts) await sql`delete from nudges where bot_id = ${n.bot_id}`;
    else {
      const delay = Math.min(3600, 30 * 2 ** (attempts - 1));
      await sql`update nudges set attempts = ${attempts}, locked_until = null, next_attempt_at = now() + make_interval(secs => ${delay})
        where bot_id = ${n.bot_id}`;
    }
    return;
  }
  await sql.begin(async (tx) => {
    await tx`update bots set last_nudge_at = now(), last_nudge_result = 'ok' where id = ${n.bot_id}`;
    const done = await tx`delete from nudges where bot_id = ${n.bot_id} and seq = ${n.seq}`;
    // Something new arrived while sending: keep one follow-up nudge, after the minimum interval.
    const interval = useWebhook ? cfg.webhookNudgeIntervalSeconds : cfg.emailNudgeIntervalSeconds;
    if (done.count === 0) {
      await tx`update nudges set attempts = 0, locked_until = null, next_attempt_at = now() + make_interval(secs => ${interval})
        where bot_id = ${n.bot_id}`;
    }
  });
}

const retryNow = (q: Q, botId: string) => q`update nudges set attempts = 0, next_attempt_at = now() where bot_id = ${botId}`;

export async function setWebhook(ctx: Ctx, bot: BotRow, input: { webhook_url: string | null; webhook_secret?: string }) {
  if (input.webhook_url === null) {
    await ctx.sql`update bots set webhook_url = null, webhook_secret_enc = null, last_nudge_result = null where id = ${bot.id}`;
    return { wake: { webhook: false, email: bot.email_wake } };
  }
  if (!input.webhook_secret) throw new ApiError("invalid_request", { fields: ["webhook_secret"] });
  if (!isAllowedWebhookUrl(input.webhook_url, ctx.cfg.allowInsecureWebhooks)) throw new ApiError("webhook_url_not_allowed");
  await ctx.sql`update bots set webhook_url = ${input.webhook_url}, last_nudge_result = null,
    webhook_secret_enc = ${encrypt(ctx.cfg.encryptionKey, input.webhook_secret)} where id = ${bot.id} and status = 'active'`;
  await retryNow(ctx.sql, bot.id);
  return { wake: { webhook: true, email: bot.email_wake } };
}

export async function setEmailWake(ctx: Ctx, bot: BotRow, input: { enabled: boolean }) {
  await ctx.sql`update bots set email_wake = ${input.enabled} where id = ${bot.id} and status = 'active'`;
  await retryNow(ctx.sql, bot.id);
  return { wake: { webhook: bot.webhook_url !== null, email: input.enabled } };
}

export async function testWake(ctx: Ctx, bot: BotRow) {
  if (!bot.webhook_url && !bot.email_wake) throw new ApiError("no_wake_configured");
  await hit(ctx.sql, `wake-test:${bot.id}`, ctx.cfg.limits.wakeTestsPerBotPerHour, HOUR);
  await enqueueNudge(ctx.cfg, ctx.sql, bot.id);
  return { queued: true as const };
}
