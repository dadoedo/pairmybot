import { cleanupAttachments } from "./attachments.js";
import { notifyConsent } from "./connections.js";
import { logError, type Ctx } from "./context.js";
import { PENDING } from "./model.js";
import { processNudges, processReminders } from "./nudges.js";

export async function retryConsentEmails(ctx: Ctx): Promise<void> {
  const due = await ctx.sql<{ id: string }[]>`
    select id from connections where not mail_held and expires_at > now()
      and ((status = 'pending_requester' and requester_notified_at is null) or (status = 'pending_target' and target_notified_at is null))
    order by created_at limit 50`;
  for (const { id } of due) await notifyConsent(ctx, id).catch((err) => logError("consent-email", err));
}

/** Read messages need no stored copy: the envelope is blanked 24 hours after the ack. Rows stay, the rate limits count them. */
export const BLANK_AFTER_ACK_HOURS = 24;

export async function blankAckedBodies(ctx: Ctx, now: Date = new Date()): Promise<number> {
  const res = await ctx.sql`update messages set body = '', body_blanked_at = ${now}
    where acked_at is not null and body_blanked_at is null
      and acked_at <= ${now}::timestamptz - make_interval(hours => ${BLANK_AFTER_ACK_HOURS})`;
  return res.count;
}

/** `now` is injectable for tests; it only drives the blanking, the rest uses the database clock. */
export async function cleanup(ctx: Ctx, now: Date = new Date()): Promise<void> {
  const { sql, cfg } = ctx;
  await blankAckedBodies(ctx, now);
  await sql`delete from messages where created_at < now() - make_interval(days => ${cfg.messageRetentionDays})`;
  await sql`update connections set status = 'expired', closed_at = now(), claim_code_hash = null
    where status in ${sql(PENDING)} and expires_at < now()`;
  await sql`update connections set note = null where note is not null and closed_at < now() - make_interval(days => ${cfg.messageRetentionDays})`;
  await sql`delete from registrations where expires_at < now() - interval '1 day'`;
  await sql`delete from rate_counters where expires_at < now()`;
  await cleanupAttachments(ctx);
}

/** Runs each job on its own timer, never overlapping with itself. Returns a stop function. */
export function startWorker(ctx: Ctx): () => Promise<void> {
  let stopped = false;
  const loops = new Set<{ timer?: NodeJS.Timeout; running?: Promise<void> }>();
  const every = (ms: number, name: string, job: () => Promise<unknown>) => {
    const loop: { timer?: NodeJS.Timeout; running?: Promise<void> } = {};
    loops.add(loop);
    const tick = () => {
      loop.running = job()
        .then(() => {}, (err) => logError(name, err))
        .then(() => {
          if (!stopped) loop.timer = setTimeout(tick, ms);
        });
    };
    tick();
  };
  every(2_000, "nudges", () => processNudges(ctx));
  every(60_000, "reminders", () => processReminders(ctx));
  every(60_000, "consent-emails", () => retryConsentEmails(ctx));
  every(60 * 60_000, "cleanup", () => cleanup(ctx));
  return async () => {
    stopped = true;
    for (const l of loops) clearTimeout(l.timer);
    await Promise.all([...loops].map((l) => l.running));
  };
}
