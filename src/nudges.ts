import type { Config } from "./config.js";
import { logError, logEvent, type Ctx } from "./context.js";
import { decrypt, encrypt } from "./crypto.js";
import type { Fragment, Q } from "./db.js";
import { isSuppressed, sendOwnerWakeAlert, sendWakeEmail } from "./emails.js";
import { ApiError } from "./errors.js";
import { HOUR, hit } from "./limits.js";
import type { BotRow, WakeResult } from "./model.js";
import { buildNudge, isAllowedWebhookUrl, type WebhookAuth } from "./webhook.js";

// How a bot learns that something is waiting, most direct first:
//   1. a nudge: webhook, or email if the webhook keeps failing or there is none (this queue);
//   2. reminders, while the bot has not read its inbox since the nudge (processReminders);
//   3. an email to the owner, at most once a day, when none of that got the inbox read.
// A bot may also declare that a scheduled job reads its inbox (set_poll_wake); then nothing is pushed.
// `wake_pending_since` ties it together: set when something arrives, cleared when the inbox is read.
// `wake_nudged_at` is when a wake first got through for that wait; only from then on is the bot late.

/** Something this bot has not handled yet: an unacknowledged message or a connection that became active. */
const pendingWork = (q: Q, botId: string | Fragment) => q`(
  exists (select 1 from messages m join connections c on c.id = m.connection_id
          where m.recipient_bot_id = ${botId} and m.acked_at is null and c.status = 'active')
  or exists (select 1 from connections c where c.status = 'active'
             and ((c.requester_bot_id = ${botId} and c.requester_seen_at is null) or (c.target_bot_id = ${botId} and c.target_seen_at is null))))`;

/**
 * Notes that something arrived and queues a wake-up. Nudges already pending collapse into one. A bot
 * without webhook or email wake gets no nudge, but is still marked, so the reminder job can tell its owner.
 */
export async function enqueueNudge(cfg: Config, q: Q, botId: string): Promise<void> {
  await q`update bots set wake_pending_since = coalesce(wake_pending_since, now()) where id = ${botId} and status = 'active'`;
  await q`
    insert into nudges (bot_id, next_attempt_at)
    select id, greatest(now(), coalesce(last_nudge_at, '-infinity') + make_interval(secs =>
      case when webhook_url is not null then ${cfg.webhookNudgeIntervalSeconds}::int else ${cfg.emailNudgeIntervalSeconds}::int end))
    from bots where id = ${botId} and status = 'active' and (webhook_url is not null or email_wake)
    on conflict (bot_id) do update set seq = nudges.seq + 1`;
}

/**
 * The bot read its inbox: the wait is over, and a nudge still queued would only wake it again. A nudge
 * being delivered right now is left alone (deliver drops it on its next round if nothing new arrived).
 * The nudge is dropped before the inbox is read, so anything that queues a new one after this commits
 * after it too and gets its own nudge, and anything whose nudge this drops is in the inbox the bot reads next.
 */
export async function inboxRead(q: Q, botId: string): Promise<void> {
  await q`update bots set last_inbox_at = now(), wake_pending_since = null, wake_nudged_at = null, reminders_sent = 0 where id = ${botId}`;
  await q`delete from nudges where bot_id = ${botId} and (locked_until is null or locked_until < now())`;
}

/** After a wake method was set or changed: wake the bot for whatever is already waiting. */
async function catchUp(ctx: Ctx, botId: string): Promise<void> {
  const [row] = await ctx.sql<{ pending: boolean }[]>`select ${pendingWork(ctx.sql, botId)} as pending`;
  if (row!.pending) await enqueueNudge(ctx.cfg, ctx.sql, botId);
  // A nudge that was backing off against the old settings is tried again now.
  await ctx.sql`update nudges set attempts = 0, next_attempt_at = now() where bot_id = ${botId}`;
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

type Channel = WakeResult["channel"];

interface WakeTarget {
  id: string;
  agent_email: string;
  status: string;
  webhook_url: string | null;
  webhook_secret_enc: string | null;
  webhook_auth: WebhookAuth;
  email_wake: boolean;
  webhook_failures: number;
  reminders_sent: number;
  /** Seconds since the last nudge email, null if there never was one. */
  email_age: number | null;
}

interface Attempt {
  /** The last channel tried. Null if the bot cannot be woken. */
  result: WakeResult | null;
  /** Set when the only channel left is email and the last nudge email is too recent: try again in this many seconds. */
  retryIn?: number;
}

/**
 * One real wake attempt. The webhook comes first; email is used when there is no webhook, when the
 * webhook has now failed `webhookFailuresBeforeEmail` times in a row, or for later reminders (a webhook
 * that answers 2xx but never leads to an inbox read is no better than a failing one). One nudge wakes
 * the bot through one channel only. `only` and attempt "test" are for test_wake: exactly that channel, no fallback.
 */
async function attemptWake(ctx: Ctx, botId: string, attempt: number | "test", only?: Channel): Promise<Attempt> {
  const { cfg, sql } = ctx;
  const test = attempt === "test";
  const [bot] = await sql<WakeTarget[]>`
    select id, agent_email, status, webhook_url, webhook_secret_enc, webhook_auth, email_wake, webhook_failures, reminders_sent,
      extract(epoch from now() - last_email_nudge_at)::float8 as email_age
    from bots where id = ${botId}`;
  if (!bot || bot.status !== "active") return { result: null };
  const canWebhook = only !== "email" && Boolean(bot.webhook_url && bot.webhook_secret_enc);
  const canEmail = only !== "webhook" && bot.email_wake && !(await isSuppressed(sql, bot.agent_email));
  if (!canWebhook && !canEmail) return { result: null };

  const record = async (result: WakeResult, error?: string) => {
    result.at = new Date().toISOString();
    console.log(JSON.stringify({ level: "info", event: "wake", bot_id: bot.id, channel: result.channel, status: result.http_status, ok: result.ok, attempt, error }));
    await sql`update bots set last_wake = ${sql.json({ ...result })}, last_nudge_at = ${result.ok ? sql`now()` : sql`last_nudge_at`},
      wake_nudged_at = ${result.ok ? sql`case when wake_pending_since is not null then coalesce(wake_nudged_at, now()) end` : sql`wake_nudged_at`}
      where id = ${bot.id}`;
    return result;
  };
  // Only the error's code or class: messages could contain the URL.
  const errorCode = (err: unknown) => (err as { code?: unknown }).code?.toString() ?? (err as Error).name;

  let last: WakeResult | null = null;
  const emailFirst = !test && canEmail && bot.reminders_sent >= 2;
  if (canWebhook && !emailFirst) {
    const result: WakeResult = { channel: "webhook", ok: false, http_status: null, at: "" };
    let error: string | undefined;
    try {
      const secret = decrypt(cfg.encryptionKey, bot.webhook_secret_enc!);
      result.http_status = await ctx.webhooks.send(buildNudge(bot.webhook_url!, secret, bot.webhook_auth));
      result.ok = result.http_status >= 200 && result.http_status < 300;
    } catch (err) {
      error = errorCode(err);
    }
    last = await record(result, error);
    // A failed test says nothing new about real nudges, so it does not count towards the fallback.
    const failures = result.ok ? 0 : bot.webhook_failures + (test ? 0 : 1);
    if (failures !== bot.webhook_failures) await sql`update bots set webhook_failures = ${failures} where id = ${bot.id}`;
    if (result.ok || test || !canEmail || failures < cfg.webhookFailuresBeforeEmail) return { result: last };
  }

  if (!test && bot.email_age !== null && bot.email_age < cfg.emailNudgeIntervalSeconds) {
    return { result: last, retryIn: Math.ceil(cfg.emailNudgeIntervalSeconds - bot.email_age) };
  }
  const result: WakeResult = { channel: "email", ok: false, http_status: null, at: "" };
  let error: string | undefined;
  try {
    await sendWakeEmail(ctx, bot.agent_email);
    result.ok = true;
    await sql`update bots set last_email_nudge_at = now() where id = ${bot.id}`;
  } catch (err) {
    error = errorCode(err);
  }
  return { result: await record(result, error) };
}

async function deliver(ctx: Ctx, n: Claimed): Promise<void> {
  const { cfg, sql } = ctx;
  // Nothing is waiting any more (the inbox was read, or everything was acknowledged): the nudge is moot.
  // Whatever arrives later sets wake_pending_since again before it queues its nudge.
  const [live] = await sql`select 1 from bots where id = ${n.bot_id} and wake_pending_since is not null`;
  if (!live) {
    const dropped = await sql`delete from nudges where bot_id = ${n.bot_id} and seq = ${n.seq}`;
    if (!dropped.count) await sql`update nudges set locked_until = null where bot_id = ${n.bot_id}`;
    return;
  }
  const attempts = n.attempts + 1;
  const { result, retryIn } = await attemptWake(ctx, n.bot_id, attempts);
  if (retryIn !== undefined) {
    await sql`update nudges set locked_until = null, next_attempt_at = now() + make_interval(secs => ${retryIn}) where bot_id = ${n.bot_id}`;
    return;
  }
  if (!result || (!result.ok && attempts >= cfg.nudgeMaxAttempts)) {
    // Given up, or nothing to do. If something still waits unread, the reminder job takes over.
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

// ---------------------------------------------------------------- reminders and the owner alert

const MINUTE = 60;
/**
 * After a nudge, the bot gets this long to read its inbox before each reminder. Counted from the first
 * wake that got through for the current wait (wake_nudged_at), or from when the first thing arrived if
 * none has yet: a bot that only now set up its wake for mail that waited for days is not late yet, so the
 * catch-up nudge is not followed by every overdue reminder at once.
 */
export const REMINDER_DELAYS_SECONDS = [15 * MINUTE, HOUR, 6 * HOUR, 24 * HOUR];
/**
 * The owner is not emailed about things that have been waiting longer than this: by then they know, or do
 * not care. It also ends the wait itself (every reminder is due well before), so long-unread bots do not
 * fill the reminder job's batch; the next arrival starts a new wait.
 *
 * Like the reminders and the owner's grace period, it is counted from the same point: the first wake that
 * got through, else the first arrival. All three then follow one clock, so the reminders a late wake
 * starts are not cut off by a window that began before it. It stays bounded: wake_nudged_at is set once
 * per wait, so no wait lasts longer than this after its first wake, or after its first arrival if none got through.
 */
export const OWNER_ALERT_MAX_AGE_SECONDS = 3 * 24 * HOUR;

interface Waiting {
  id: string;
  name: string;
  agent_email: string;
  owner_email: string;
  confirmed: boolean;
  webhook: boolean;
  email_wake: boolean;
  poll_interval_minutes: number | null;
  reminders_sent: number;
  last_wake: WakeResult | null;
  /** wake_pending_since as Postgres prints it: exact to the microsecond, unlike a JS Date. */
  pending_since: string;
  /** Seconds since the first wake that got through for this wait, or since the first arrival if none has (see REMINDER_DELAYS_SECONDS). */
  age: number;
  pending: boolean;
  queued: boolean;
  alerted_recently: boolean;
}

/**
 * How long something may wait unread before the owner is told. Short when nothing can reach the bot,
 * longer when a wake went out and may still be acted on.
 */
function ownerAlertGraceSeconds(b: Waiting, pushable: boolean): number {
  if (pushable) return b.last_wake && !b.last_wake.ok ? 10 * MINUTE : 75 * MINUTE; // 75: after the 15 minute and 1 hour reminders
  if (b.poll_interval_minutes) return (2 * b.poll_interval_minutes + 5) * MINUTE;
  return 5 * MINUTE;
}

/** For every bot with something waiting that it has not looked at: remind it, and in the end tell its owner. */
export async function processReminders(ctx: Ctx): Promise<void> {
  const { sql } = ctx;
  const waiting = await sql<Waiting[]>`
    select b.id, b.name, b.agent_email, a.email as owner_email, b.owner_confirmed_at is not null as confirmed,
      (b.webhook_url is not null and b.webhook_secret_enc is not null) as webhook, b.email_wake, b.poll_interval_minutes,
      b.reminders_sent, b.last_wake, b.wake_pending_since::text as pending_since, extract(epoch from now() - coalesce(b.wake_nudged_at, b.wake_pending_since))::float8 as age,
      ${pendingWork(sql, sql`b.id`)} as pending,
      exists (select 1 from nudges n where n.bot_id = b.id) as queued,
      coalesce(b.owner_alerted_at > now() - interval '1 day', false) as alerted_recently
    from bots b join accounts a on a.id = b.account_id
    where b.status = 'active' and b.wake_pending_since is not null
    order by b.wake_pending_since limit 200`;
  for (const b of waiting) {
    try {
      if (!b.pending || b.age > OWNER_ALERT_MAX_AGE_SECONDS) {
        // Acknowledged or closed without an inbox read in between: nothing to chase. Or chased for so
        // long that nothing more will be done about it. Only this very wait ends: if something new
        // arrived since the snapshot, its wait carries on.
        const ended = await sql`update bots set wake_pending_since = null, wake_nudged_at = null, reminders_sent = 0
          where id = ${b.id} and wake_pending_since = ${b.pending_since}::timestamptz
            and ${b.pending ? sql`true` : sql`not ${pendingWork(sql, sql`bots.id`)}`}`;
        if (ended.count && b.pending) logEvent("wake_given_up", { bot_id: b.id, reminders: b.reminders_sent });
        continue;
      }
      const pushable = b.webhook || (b.email_wake && !(await isSuppressed(sql, b.agent_email)));
      const due = REMINDER_DELAYS_SECONDS[b.reminders_sent];
      if (pushable && !b.queued && due !== undefined && b.age >= due && (await queueReminder(ctx, b))) {
        logEvent("wake_reminder", { bot_id: b.id, reminder: b.reminders_sent + 1 });
      }
      if (b.confirmed && !b.alerted_recently && b.age >= ownerAlertGraceSeconds(b, pushable) && b.age <= OWNER_ALERT_MAX_AGE_SECONDS) {
        await alertOwner(ctx, b);
      }
    } catch (err) {
      logError("wake-reminder", err);
    }
  }
}

/**
 * Queues one reminder and uses up its stage, both or neither: only while this same wait is still on
 * (not read, not replaced by a new one) and at the stage the snapshot saw, and only if no nudge is queued.
 * The bot row stays locked until both are written, so an inbox read waits for it or comes first.
 */
async function queueReminder(ctx: Ctx, b: Waiting): Promise<boolean> {
  return ctx.sql.begin(async (tx) => {
    const [same] = await tx`select 1 from bots where id = ${b.id} and status = 'active'
      and wake_pending_since = ${b.pending_since}::timestamptz and reminders_sent = ${b.reminders_sent} for update`;
    if (!same) return false;
    const queued = await tx`insert into nudges (bot_id) values (${b.id}) on conflict (bot_id) do nothing returning bot_id`;
    if (!queued.length) return false;
    await tx`update bots set reminders_sent = reminders_sent + 1 where id = ${b.id}`;
    return true;
  });
}

async function alertOwner(ctx: Ctx, b: Waiting): Promise<void> {
  const { sql } = ctx;
  if (await isSuppressed(sql, b.owner_email)) return;
  // Claimed first, so two workers cannot both send; given back if the email fails.
  const claimed = await sql`update bots set owner_alerted_at = now()
    where id = ${b.id} and (owner_alerted_at is null or owner_alerted_at <= now() - interval '1 day') returning 1`;
  if (!claimed.length) return;
  try {
    await sendOwnerWakeAlert(ctx, { ownerEmail: b.owner_email, botName: b.name, agentEmail: b.agent_email });
    logEvent("owner_wake_alert", { bot_id: b.id, outcome: "sent" });
  } catch (err) {
    await sql`update bots set owner_alerted_at = null where id = ${b.id}`;
    logEvent("owner_wake_alert", { bot_id: b.id, outcome: "failed" });
    throw err;
  }
}

// ---------------------------------------------------------------- what the bot is told

export type WakeWarning = "no_wake_configured" | "wake_failing" | "agent_email_suppressed";
export const WAKE_WARNINGS: [WakeWarning, ...WakeWarning[]] = ["no_wake_configured", "wake_failing", "agent_email_suppressed"];

/**
 * The bot's wake methods, and what is wrong with them. Returned with the calls a bot makes while its
 * human is around (me, request_connection, claim_invite, list_inbox, the wake setters), so a bot that
 * cannot be woken finds out then and not when a message has been missed. The skill maps each code to a fixed repair.
 */
export async function wakeStatus(ctx: Ctx, botId: string) {
  const [b] = await ctx.sql<{
    webhook: boolean; email_wake: boolean; poll_interval_minutes: number | null; agent_email: string; last_wake: WakeResult | null;
    last_inbox_at: Date | null; webhook_failures: number; waiting: number | null; since_nudged: number | null;
  }[]>`
    select webhook_url is not null as webhook, email_wake, poll_interval_minutes, agent_email, last_wake, last_inbox_at, webhook_failures,
      extract(epoch from now() - wake_pending_since)::float8 as waiting, extract(epoch from now() - wake_nudged_at)::float8 as since_nudged
    from bots where id = ${botId}`;
  if (!b) throw new ApiError("unauthorized");
  const suppressed = b.email_wake && (await isSuppressed(ctx.sql, b.agent_email));
  const email = b.email_wake && !suppressed;
  const poll = b.poll_interval_minutes !== null;
  const warnings: WakeWarning[] = [];
  if (suppressed) warnings.push("agent_email_suppressed");
  if (!b.webhook && !email && !poll) warnings.push("no_wake_configured");
  else {
    // Failing: the latest attempt failed, the webhook is being covered for by email, or a wake went
    // unanswered for longer than the bot should need to read its inbox. With a push method that is
    // counted from the first wake that got through for this wait, not from when things started waiting:
    // a bot that just set up its wake for mail that waited all along is not late yet.
    const overdue = b.webhook || email
      ? b.since_nudged !== null && b.since_nudged > 20 * MINUTE
      : b.waiting !== null && b.waiting > (2 * b.poll_interval_minutes! + 5) * MINUTE;
    const webhookDown = b.webhook && b.webhook_failures >= ctx.cfg.webhookFailuresBeforeEmail;
    if ((b.last_wake && !b.last_wake.ok && (b.webhook || email)) || webhookDown || overdue) warnings.push("wake_failing");
  }
  return {
    wake: { webhook: b.webhook, email: b.email_wake, poll, last_result: b.last_wake, last_inbox_at: b.last_inbox_at?.toISOString() ?? null },
    warnings,
  };
}

/** The short form the wake setters and the connection calls return. */
export async function wakeSummary(ctx: Ctx, botId: string) {
  const { wake, warnings } = await wakeStatus(ctx, botId);
  return { wake: { webhook: wake.webhook, email: wake.email, poll: wake.poll }, warnings };
}

// ---------------------------------------------------------------- settings

export async function setWebhook(ctx: Ctx, bot: BotRow, input: { webhook_url: string | null; webhook_secret?: string; webhook_auth: WebhookAuth }) {
  if (input.webhook_url === null) {
    await ctx.sql`update bots set webhook_url = null, webhook_secret_enc = null, last_wake = null, webhook_failures = 0 where id = ${bot.id}`;
    return wakeSummary(ctx, bot.id);
  }
  if (!input.webhook_secret) throw new ApiError("invalid_request", { fields: ["webhook_secret"] });
  // This secret is made by the bot's helper (256 random bits); anything short is a mistake, not a choice.
  if (input.webhook_auth === "timestamped_hmac_sha256" && input.webhook_secret.length < 32) throw new ApiError("invalid_request", { fields: ["webhook_secret"] });
  if (!isAllowedWebhookUrl(input.webhook_url, ctx.cfg.allowInsecureWebhooks)) throw new ApiError("webhook_url_not_allowed");
  await ctx.sql`update bots set webhook_url = ${input.webhook_url}, webhook_auth = ${input.webhook_auth}, last_wake = null, webhook_failures = 0,
    webhook_secret_enc = ${encrypt(ctx.cfg.encryptionKey, input.webhook_secret)} where id = ${bot.id} and status = 'active'`;
  await catchUp(ctx, bot.id);
  return wakeSummary(ctx, bot.id);
}

export async function setEmailWake(ctx: Ctx, bot: BotRow, input: { enabled: boolean }) {
  await ctx.sql`update bots set email_wake = ${input.enabled} where id = ${bot.id} and status = 'active'`;
  if (input.enabled) await catchUp(ctx, bot.id);
  return wakeSummary(ctx, bot.id);
}

/** The bot says a scheduled job reads its inbox every so many minutes (null: no longer). Nothing is pushed for this. */
export async function setPollWake(ctx: Ctx, bot: BotRow, input: { interval_minutes: number | null }) {
  await ctx.sql`update bots set poll_interval_minutes = ${input.interval_minutes} where id = ${bot.id} and status = 'active'`;
  return wakeSummary(ctx, bot.id);
}

/** Delivers right away, bypassing the queue, so the bot sees what the receiver answered. */
export async function testWake(ctx: Ctx, bot: BotRow, input: { channel?: Channel } = {}) {
  if (!bot.webhook_url && !bot.email_wake) throw new ApiError("no_wake_configured");
  await hit(ctx.sql, `wake-test:${bot.id}`, ctx.cfg.limits.wakeTestsPerBotPerHour, HOUR);
  const [queued] = await ctx.sql<{ seq: number }[]>`select seq from nudges where bot_id = ${bot.id}`;
  const { result } = await attemptWake(ctx, bot.id, "test", input.channel);
  if (!result) throw new ApiError("no_wake_configured");
  // A test that got through woke the bot for real, so a nudge queued before it (the catch-up after
  // set_webhook, typically) would only wake it a second time.
  if (result.ok && queued) await ctx.sql`delete from nudges where bot_id = ${bot.id} and seq = ${queued.seq}`;
  return { channel: result.channel, delivered: result.ok, http_status: result.http_status };
}
