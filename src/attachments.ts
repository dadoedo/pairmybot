import { logError, logEvent, type Ctx } from "./context.js";
import type { Q } from "./db.js";
import { ApiError } from "./errors.js";
import { DAY, HOUR } from "./limits.js";
import type { BotRow, ConnectionStatus } from "./model.js";
import type { R2 } from "./r2.js";

/** AES-256-GCM adds a 16-byte tag, so a file of n bytes is stored as n + 16. */
export const GCM_TAG_BYTES = 16;
/** Fixed upper bound: the metadata of more files would not fit the envelope next to a full-length text. */
export const MAX_ATTACHMENTS = 4;
const UPLOAD_URL_SECONDS = 15 * 60;
const DOWNLOAD_URL_SECONDS = 10 * 60;

const objectKey = (id: string) => `attachments/${id}`;

function storage(ctx: Ctx): R2 {
  if (!ctx.r2) throw new ApiError("attachments_disabled");
  return ctx.r2;
}

/** What a helper needs to know before it uploads. Null when this server has no object storage. */
export function attachmentLimits(ctx: Ctx) {
  const { limits } = ctx.cfg;
  return ctx.r2 && {
    max_file_bytes: limits.attachmentMaxBytes,
    max_files: limits.attachmentMaxPerMessage,
    max_message_bytes: limits.attachmentMaxMessageBytes,
    retention_hours: limits.attachmentRetentionHours,
  };
}

async function requireActiveConnection(q: Q, bot: BotRow, connectionId: string): Promise<void> {
  const [conn] = await q<{ status: ConnectionStatus }[]>`
    select status from connections where id = ${connectionId} and (requester_bot_id = ${bot.id} or target_bot_id = ${bot.id})`;
  if (!conn) throw new ApiError("connection_not_found");
  if (conn.status !== "active") throw new ApiError("connection_not_active");
}

/** Reserves space and returns an upload link. Only the size of the encrypted file is known here. */
export async function presignUpload(ctx: Ctx, bot: BotRow, input: { connection_id: string; ciphertext_bytes: number }) {
  const r2 = storage(ctx);
  const { limits } = ctx.cfg;
  const bytes = input.ciphertext_bytes;
  await requireActiveConnection(ctx.sql, bot, input.connection_id);
  if (bytes > limits.attachmentMaxBytes + GCM_TAG_BYTES) throw new ApiError("attachment_too_large");
  // The link must not outlive the reservation, or an upload could arrive after its cleanup.
  const urlSeconds = Math.min(UPLOAD_URL_SECONDS, limits.attachmentUnattachedTtlSeconds);

  const id = await ctx.sql.begin(async (tx) => {
    // One reservation at a time, so parallel requests cannot all pass the same check.
    await tx`select pg_advisory_xact_lock(hashtextextended('attachments:quota', 0))`;
    // Deleted rows count too: deleting a file does not give the day's allowance back.
    const [used] = await tx<{ hour: number; connection_bytes: number; bot_bytes: number }[]>`
      select count(*) filter (where connection_id = ${input.connection_id} and created_at > now() - interval '1 hour')::int as hour,
        coalesce(sum(ciphertext_bytes) filter (where connection_id = ${input.connection_id}), 0)::float8 as connection_bytes,
        coalesce(sum(ciphertext_bytes) filter (where sender_bot_id = ${bot.id}), 0)::float8 as bot_bytes
      from attachments
      where created_at > now() - interval '24 hours' and (connection_id = ${input.connection_id} or sender_bot_id = ${bot.id})`;
    if (used!.hour >= limits.attachmentsPerConnectionPerHour) throw new ApiError("attachment_limit_reached", { retry_after_seconds: HOUR });
    if (used!.connection_bytes + bytes > limits.attachmentBytesPerConnectionPerDay || used!.bot_bytes + bytes > limits.attachmentBytesPerBotPerDay) {
      throw new ApiError("attachment_limit_reached", { retry_after_seconds: DAY });
    }
    const [total] = await tx<{ bytes: number }[]>`
      select coalesce(sum(ciphertext_bytes), 0)::float8 as bytes from attachments where status <> 'deleted'`;
    if (total!.bytes + bytes > limits.attachmentGlobalMaxBytes) throw new ApiError("attachment_storage_full", { retry_after_seconds: HOUR });
    const [row] = await tx<{ id: string }[]>`
      insert into attachments (connection_id, sender_bot_id, ciphertext_bytes, expires_at)
      values (${input.connection_id}, ${bot.id}, ${bytes}, now() + make_interval(secs => ${limits.attachmentUnattachedTtlSeconds}))
      returning id`;
    return row!.id;
  });
  return {
    attachment_id: id,
    upload_url: r2.uploadUrl(objectKey(id), bytes, urlSeconds),
    expires_at: new Date(Date.now() + urlSeconds * 1000).toISOString(),
    required_headers: { "content-length": String(bytes) },
  };
}

type SendInput = { connection_id: string; attachment_ids?: string[] };

/**
 * Checks that every file is this bot's, for this connection, uploaded and of the announced size. Runs
 * before the send transaction, so no lock is held while storage answers. It returns the problem
 * instead of throwing it: the retry of a message that was already stored must still be answered as a
 * duplicate, although its files are no longer pending or this server no longer has storage.
 */
export async function checkUploads(ctx: Ctx, bot: BotRow, input: SendInput): Promise<ApiError | null> {
  const ids = input.attachment_ids ?? [];
  if (!ids.length) return null;
  const { limits } = ctx.cfg;
  const { r2 } = ctx;
  if (!r2) return new ApiError("attachments_disabled");
  if (ids.length > limits.attachmentMaxPerMessage || new Set(ids).size !== ids.length) return new ApiError("invalid_request", { fields: ["attachment_ids"] });
  const rows = await ctx.sql<{ id: string; ciphertext_bytes: number }[]>`
    select id, ciphertext_bytes from attachments
    where id in ${ctx.sql(ids)} and sender_bot_id = ${bot.id} and connection_id = ${input.connection_id}
      and status = 'pending' and expires_at > now()`;
  if (rows.length !== ids.length) return new ApiError("attachment_not_ready");
  const plainBytes = rows.reduce((sum, r) => sum + r.ciphertext_bytes - GCM_TAG_BYTES, 0);
  if (plainBytes > limits.attachmentMaxMessageBytes) return new ApiError("attachment_too_large");
  try {
    const sizes = await Promise.all(rows.map((r) => r2.size(objectKey(r.id))));
    return sizes.every((size, i) => size === rows[i]!.ciphertext_bytes) ? null : new ApiError("attachment_not_ready");
  } catch (err) {
    logError("attachment-head", err);
    return new ApiError("storage_unavailable");
  }
}

/** Inside the send transaction: ties the files to the message, all or nothing. A file can be used once. */
export async function bindUploads(ctx: Ctx, tx: Q, bot: BotRow, input: SendInput, messageId: string): Promise<void> {
  const ids = input.attachment_ids ?? [];
  if (!ids.length) return;
  const res = await tx`
    update attachments set status = 'attached', message_id = ${messageId}, attached_at = now(),
      expires_at = now() + make_interval(hours => ${ctx.cfg.limits.attachmentRetentionHours})
    where id in ${tx(ids)} and sender_bot_id = ${bot.id} and connection_id = ${input.connection_id}
      and status = 'pending' and expires_at > now()`;
  if (res.count !== ids.length) throw new ApiError("attachment_not_ready");
}

/** A short-lived download link, for either bot of an active connection. */
export async function presignDownload(ctx: Ctx, bot: BotRow, input: { id: string }) {
  const r2 = storage(ctx);
  const [row] = await ctx.sql<{ connection_id: string; ciphertext_bytes: number; seconds_left: number }[]>`
    select a.connection_id, a.ciphertext_bytes, floor(extract(epoch from a.expires_at - now()))::int as seconds_left
    from attachments a join connections c on c.id = a.connection_id
    where a.id = ${input.id} and a.status = 'attached' and (c.requester_bot_id = ${bot.id} or c.target_bot_id = ${bot.id})`;
  if (!row || row.seconds_left < 1) throw new ApiError("attachment_not_found");
  // As in list_inbox: what came over a connection that has ended is no longer handed out.
  await requireActiveConnection(ctx.sql, bot, row.connection_id);
  const seconds = Math.min(DOWNLOAD_URL_SECONDS, row.seconds_left);
  return {
    download_url: r2.downloadUrl(objectKey(input.id), seconds),
    expires_at: new Date(Date.now() + seconds * 1000).toISOString(),
    ciphertext_bytes: row.ciphertext_bytes,
  };
}

const CLEANUP_BATCH = 20;
/** Stops a pass while storage is not answering at all; the next hourly run goes on. */
const CLEANUP_MAX_MS = 5 * 60_000;

/**
 * Deletes expired files, sent or never sent, from storage. A row is marked only after its object is
 * gone, so a failed delete is tried again on the next run. Within a run each file is tried once, so one
 * that keeps failing does not hold back the others. The bucket's own lifecycle rule is the
 * safety net behind this.
 */
export async function cleanupAttachments(ctx: Ctx): Promise<void> {
  const { sql, r2 } = ctx;
  await sql`delete from attachments where status = 'deleted' and created_at < now() - interval '2 days'`;
  if (!r2) return;
  const deadline = Date.now() + CLEANUP_MAX_MS;
  const expired = await sql<{ id: string }[]>`
    select id from attachments where status <> 'deleted' and expires_at <= now() order by expires_at`;
  const errors: unknown[] = [];
  for (let i = 0; i < expired.length && Date.now() < deadline; i += CLEANUP_BATCH) {
    const results = await Promise.allSettled(expired.slice(i, i + CLEANUP_BATCH).map(async ({ id }) => {
      await r2.delete(objectKey(id));
      await sql`update attachments set status = 'deleted', deleted_at = now() where id = ${id}`;
    }));
    for (const r of results) if (r.status === "rejected") errors.push(r.reason);
  }
  if (errors.length) {
    logError("attachment-cleanup", errors[0]);
    logEvent("attachment_cleanup", { expired: expired.length, failed: errors.length });
  }
}
