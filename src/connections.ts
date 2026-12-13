import { logEvent, type Ctx } from "./context.js";
import { hashCode, randomCode, randomPhrase } from "./crypto.js";
import { withRetry, type Q } from "./db.js";
import { hybridKey, invalidKeyFields, keyInfo, type HybridKey } from "./e2e.js";
import { inboxKey } from "./emailaddr.js";
import { isSuppressed, sendRequesterConsent, sendTargetConsent } from "./emails.js";
import { ApiError } from "./errors.js";
import { DAY, HOUR, hit, tryHit, unhit } from "./limits.js";
import { LIVE, PENDING, type BotRow, type ConnectionRow, type ConnectionStatus, type Purpose } from "./model.js";
import { enqueueNudge } from "./nudges.js";
import { confirmBot } from "./registration.js";

const view = (q: Q) => q`
  select c.*, ra.email as requester_email, rb.name as requester_bot_name, rb.agent_email as requester_agent_email,
         rb.status as requester_bot_status, rb.owner_confirmed_at is not null as requester_bot_confirmed, tb.name as target_name
  from connections c
  join bots rb on rb.id = c.requester_bot_id
  join accounts ra on ra.id = c.requester_account_id
  left join bots tb on tb.id = c.target_bot_id`;

export async function loadConnection(q: Q, id: string, lock = false): Promise<ConnectionRow | undefined> {
  const [row] = await q<ConnectionRow[]>`${view(q)} where c.id = ${id} ${lock ? q`for update of c` : q``}`;
  return row;
}

/**
 * What a bot sees. pending_claim is folded into pending_target so the requester can't tell whether the target has a bot.
 * `keys` are both bots' hybrid keys frozen at activation: the helper checks `own` against its key.pem and pins `peer`.
 */
export function publicConnection(c: ConnectionRow, botId: string) {
  const outgoing = c.requester_bot_id === botId;
  const requester = hybridKey(c.requester_x25519_public_key, c.requester_mlkem768_public_key);
  const target = hybridKey(c.target_x25519_public_key, c.target_mlkem768_public_key);
  const [own, peer] = outgoing ? [requester, target] : [target, requester];
  return {
    id: c.id,
    status: c.status === "pending_claim" ? ("pending_target" as const) : c.status,
    direction: outgoing ? ("outgoing" as const) : ("incoming" as const),
    peer: outgoing
      ? { owner_email: c.target_email, bot_name: c.target_name }
      : { owner_email: c.requester_email, bot_name: c.requester_bot_name as string | null },
    purpose: c.purpose,
    created_at: c.created_at.toISOString(),
    activated_at: c.activated_at?.toISOString() ?? null,
    keys: own && peer ? { own: keyInfo(own), peer: keyInfo(peer) } : null,
  };
}

/** True if either side blocked the other. */
async function isBlocked(q: Q, c: ConnectionRow, targetBotId: string | null = null): Promise<boolean> {
  const rows = await q`
    select 1 from blocks
    where (blocker_email = ${c.target_email} and (blocked_email = ${c.requester_email} or blocked_bot_id = ${c.requester_bot_id}))
       or (blocker_email = ${c.requester_email} and (blocked_email = ${c.target_email} or blocked_bot_id = ${targetBotId}))
    limit 1`;
  return rows.length > 0;
}

// ---------------------------------------------------------------- requesting

export async function requestConnection(
  ctx: Ctx,
  bot: BotRow,
  input: { owner_email: string; bot_name?: string; purpose: Purpose; note?: string },
) {
  const { cfg, sql } = ctx;
  const target = input.owner_email;
  if (!botKey(bot)) throw new ApiError("key_required");
  // The owner's exact address only: an alias of the same mailbox is a separate account with its own consent.
  if (target === bot.owner_email || inboxKey(target) === inboxKey(bot.agent_email)) throw new ApiError("cannot_connect_to_self");

  const id = await sql.begin(async (tx) => {
    const pair = [bot.owner_email, target].sort().join("|");
    await tx`select pg_advisory_xact_lock(hashtextextended(${"pair:" + pair}, 0))`;
    // Re-read under lock: serialises this bot's requests and sees a confirmation that just happened.
    const [me] = await tx<{ confirmed: boolean }[]>`
      select owner_confirmed_at is not null as confirmed from bots where id = ${bot.id} and status = 'active' for no key update`;
    if (!me) throw new ApiError("unauthorized");

    await tx`update connections set status = 'expired', closed_at = now(), claim_code_hash = null
      where requester_account_id = ${bot.account_id} and status in ${tx(PENDING)} and expires_at < now()`;
    const mine = await tx<ConnectionRow[]>`
      ${view(tx)} where (c.requester_bot_id = ${bot.id} or c.target_bot_id = ${bot.id}) and c.status in ${tx(LIVE)}`;
    const connected = mine.find((c) => {
      const { peer, status } = publicConnection(c, bot.id);
      return status === "active" && peer.owner_email === target && (!input.bot_name || input.bot_name === peer.bot_name);
    });
    if (connected) return connected.id;
    const ownPending = mine.filter((c) => c.status !== "active" && c.requester_bot_id === bot.id);
    const same = ownPending.find((c) => c.target_email === target);
    if (same) return same.id;

    // Everything below that reveals owner-level state is for confirmed bots only: anyone can register
    // a bot that merely claims someone's email.
    if (me.confirmed) {
      const blocked = await tx`select 1 from blocks where blocker_email = ${bot.owner_email} and blocked_email = ${target}`;
      if (blocked.length) throw new ApiError("blocked_by_you");
      const other = await tx`
        select 1 from connections c join bots b on b.id = c.requester_bot_id join accounts a on a.id = c.requester_account_id
        where c.status in ${tx(PENDING)} and b.owner_confirmed_at is not null
          and ((c.requester_account_id = ${bot.account_id} and c.target_email = ${target})
            or (a.email = ${target} and c.target_email = ${bot.owner_email} and c.target_notified_at is not null))
        limit 1`;
      if (other.length) throw new ApiError("pending_request_exists");
      if (await isSuppressed(tx, bot.owner_email)) throw new ApiError("owner_email_suppressed");
      await hit(tx, `invites:${bot.account_id}`, cfg.limits.invitesPerOwnerPerDay, DAY, "invite_limit_reached");
    } else {
      if (ownPending.length) throw new ApiError("owner_approval_pending");
      await hit(tx, `unconfirmed-mail:${inboxKey(bot.owner_email)}`, cfg.limits.unconfirmedMailsPerOwnerPerDay, DAY);
    }

    const [row] = await tx<{ id: string }[]>`
      insert into connections (requester_bot_id, requester_account_id, target_email, target_bot_name, purpose, note,
                               pairing_phrase, invite_counted, expires_at)
      values (${bot.id}, ${bot.account_id}, ${target}, ${input.bot_name ?? null}, ${input.purpose}, ${input.note ?? null},
              ${randomPhrase()}, ${me.confirmed}, now() + make_interval(days => ${cfg.connectionRequestTtlDays}))
      returning id`;
    return row!.id;
  });

  ctx.defer(() => notifyConsent(ctx, id));
  const conn = (await loadConnection(sql, id))!;
  return { connection: publicConnection(conn, bot.id), pairing_phrase: conn.pairing_phrase };
}

/**
 * Sends the consent email that is due, if any. Runs after the response, so neither content nor timing
 * of a response depends on the target. Requests that must not reach the target (unsubscribed, blocked,
 * over the daily cap, or the address is an agent inbox) are held silently and later expire.
 */
export async function notifyConsent(ctx: Ctx, id: string): Promise<void> {
  const { cfg, sql } = ctx;
  const [due] = await sql<{ status: ConnectionStatus }[]>`
    update connections set
      requester_notified_at = case when status = 'pending_requester' then now() else requester_notified_at end,
      target_notified_at = case when status = 'pending_target' then now() else target_notified_at end
    where id = ${id} and not mail_held and expires_at > now()
      and ((status = 'pending_requester' and requester_notified_at is null) or (status = 'pending_target' and target_notified_at is null))
    returning status`;
  if (!due) return;
  const toTarget = due.status === "pending_target";
  // Addresses, links and codes never go in the log: only which connection, which side and what happened.
  const log = (outcome: string) => logEvent("consent_mail", { connection_id: id, to: toTarget ? "target" : "requester", outcome });
  const capKey = (recipient: string) => `recipient:${inboxKey(recipient)}`;
  let counted: string | undefined;
  try {
    const c = (await loadConnection(sql, id))!;
    const recipient = toTarget ? c.target_email : c.requester_email;
    const held =
      (await isSuppressed(sql, recipient)) ? "held_unsubscribed"
      : (await sql`select 1 from bots where agent_inbox_key = ${inboxKey(recipient)} limit 1`).length > 0 ? "held_agent_inbox"
      : toTarget && (await isBlocked(sql, c)) ? "held_blocked"
      : toTarget && (await tryHit(sql, capKey(recipient), cfg.limits.invitesPerRecipientPerDay, DAY)) > 0 ? "held_recipient_limit"
      : null;
    if (held) {
      await sql`update connections set mail_held = true, target_notified_at = null where id = ${id}`;
      log(held);
      return;
    }
    if (toTarget) counted = capKey(recipient);
    await (toTarget ? sendTargetConsent : sendRequesterConsent)(ctx, {
      connectionId: id,
      ownerEmail: c.requester_email,
      botName: c.requester_bot_name,
      agentEmail: c.requester_agent_email,
      targetEmail: c.target_email,
      purpose: c.purpose,
      pairingPhrase: c.pairing_phrase,
      botConfirmed: c.requester_bot_confirmed,
    });
    log("sent");
  } catch (err) {
    log("failed");
    // Leave it due again; the worker retries every minute. The recipient's daily cap counts emails
    // that were sent, so a failed attempt gives its slot back.
    if (counted) await unhit(sql, counted, DAY);
    if (toTarget) await sql`update connections set target_notified_at = null where id = ${id}`;
    else await sql`update connections set requester_notified_at = null where id = ${id}`;
    throw err;
  }
}

// ---------------------------------------------------------------- consent (called from the web pages only)

export async function approveAsRequester(ctx: Ctx, tx: Q, c: ConnectionRow): Promise<"ok" | "invite_limit" | "unavailable"> {
  if (!c.invite_counted) {
    const over = await tryHit(tx, `invites:${c.requester_account_id}`, ctx.cfg.limits.invitesPerOwnerPerDay, DAY);
    if (over) return "invite_limit";
  }
  if (!(await confirmBot(tx, c.requester_bot_id, c.requester_account_id))) return "unavailable";
  await tx`update connections set status = 'pending_target', requester_approved_at = now(), invite_counted = true where id = ${c.id}`;
  return "ok";
}

export interface PickableBot { id: string; name: string; agent_email: string; has_key: boolean }

/**
 * Only bots their owner already confirmed. Others may be impostors and have to use a claim code.
 * Bots without a public key are returned too, so the page can say why they cannot be picked.
 */
export const pickableBots = (q: Q, ownerEmail: string) => q<PickableBot[]>`
  select b.id, b.name, b.agent_email, (b.x25519_public_key is not null and b.mlkem768_public_key is not null) as has_key from bots b join accounts a on a.id = b.account_id
  where a.email = ${ownerEmail} and b.status = 'active' and b.owner_confirmed_at is not null order by b.created_at`;

export async function issueClaimCode(ctx: Ctx, tx: Q, c: ConnectionRow): Promise<string> {
  const code = randomCode();
  await tx`update connections set status = 'pending_claim', target_approved_at = coalesce(target_approved_at, now()),
      claim_code_hash = ${hashCode(ctx.cfg.encryptionKey, code)}, claim_expires_at = now() + make_interval(secs => ${ctx.cfg.claimCodeTtlSeconds})
    where id = ${c.id}`;
  return code;
}

/** Final step, after both humans approved. Returns the id of the live connection, or null if it can't go live. */
export async function activate(ctx: Ctx, tx: Q, c: ConnectionRow, targetBotId: string, claimedByBot: boolean): Promise<string | null> {
  const lockKey = [c.requester_bot_id, targetBotId].sort().join("|");
  await tx`select pg_advisory_xact_lock(hashtextextended(${"activate:" + lockKey}, 0))`;
  const [existing] = await tx<{ id: string }[]>`
    select id from connections where status = 'active'
      and ((requester_bot_id = ${c.requester_bot_id} and target_bot_id = ${targetBotId})
        or (requester_bot_id = ${targetBotId} and target_bot_id = ${c.requester_bot_id}))`;
  // Lock both bots, so a key cannot be replaced between reading it here and freezing it on the connection.
  const keys = await tx<({ id: string } & Pick<BotRow, "x25519_public_key" | "mlkem768_public_key">)[]>`
    select id, x25519_public_key, mlkem768_public_key from bots where id in (${c.requester_bot_id}, ${targetBotId}) order by id for share`;
  const keyOf = (id: string) => {
    const row = keys.find((k) => k.id === id);
    return row ? botKey(row) : null;
  };
  const [requesterKey, targetKey] = [keyOf(c.requester_bot_id), keyOf(targetBotId)];
  const missingKey = !requesterKey || !targetKey;
  if (existing || missingKey || c.requester_bot_status !== "active" || (await isBlocked(tx, c, targetBotId))) {
    await tx`update connections set status = 'cancelled', closed_at = now(), claim_code_hash = null where id = ${c.id}`;
    return existing?.id ?? null;
  }
  await tx`update connections set status = 'active', target_bot_id = ${targetBotId}, activated_at = now(), claim_code_hash = null,
      target_approved_at = coalesce(target_approved_at, now()), target_seen_at = ${claimedByBot ? tx`now()` : null},
      requester_x25519_public_key = ${requesterKey.x25519}, requester_mlkem768_public_key = ${requesterKey.mlkem768},
      target_x25519_public_key = ${targetKey.x25519}, target_mlkem768_public_key = ${targetKey.mlkem768}
    where id = ${c.id}`;
  await enqueueNudge(ctx.cfg, tx, c.requester_bot_id);
  if (!claimedByBot) await enqueueNudge(ctx.cfg, tx, targetBotId);
  return c.id;
}

export async function claimInvite(ctx: Ctx, bot: BotRow, code: string) {
  const { cfg, sql } = ctx;
  await hit(sql, `claim:${bot.id}`, cfg.limits.claimsPerBotPerHour, HOUR);
  if (!botKey(bot)) throw new ApiError("key_required");
  const id = await sql.begin(async (tx) => {
    const [found] = await tx<{ id: string }[]>`
      select id from connections where claim_code_hash = ${hashCode(cfg.encryptionKey, code)} and status = 'pending_claim'
        and claim_expires_at > now() and expires_at > now() for update`;
    if (!found) throw new ApiError("invalid_code");
    const c = (await loadConnection(tx, found.id))!;
    // The code was shown to the target's human, so its holder already knows who was invited.
    if (c.target_email !== bot.owner_email) throw new ApiError("owner_mismatch");
    if (!(await confirmBot(tx, bot.id, bot.account_id))) throw new ApiError("unauthorized");
    return activate(ctx, tx, c, bot.id, true);
  });
  if (!id) throw new ApiError("invalid_code");
  return { connection: publicConnection((await loadConnection(sql, id))!, bot.id) };
}

// ---------------------------------------------------------------- closing and blocking

const closedStatus = (status: ConnectionStatus, pendingBecomes: "declined" | "cancelled"): ConnectionStatus =>
  status === "active" ? "revoked" : PENDING.includes(status) ? pendingBecomes : status;

export async function closeConnection(tx: Q, c: ConnectionRow, pendingBecomes: "declined" | "cancelled"): Promise<void> {
  const next = closedStatus(c.status, pendingBecomes);
  if (next === c.status) return;
  await tx`update connections set status = ${next}, closed_at = now(), claim_code_hash = null where id = ${c.id}`;
}

async function ownConnection(tx: Q, bot: BotRow, id: string): Promise<ConnectionRow> {
  const c = await loadConnection(tx, id, true);
  if (!c || (c.requester_bot_id !== bot.id && c.target_bot_id !== bot.id)) throw new ApiError("connection_not_found");
  return c;
}

export async function revokeConnection(ctx: Ctx, bot: BotRow, id: string) {
  await ctx.sql.begin(async (tx) => closeConnection(tx, await ownConnection(tx, bot, id), "cancelled"));
  return { connection: publicConnection((await loadConnection(ctx.sql, id))!, bot.id) };
}

/** Blocks the other side of a connection and closes everything between blocker and blocked. */
export async function blockPeer(tx: Q, c: ConnectionRow, blocker: "requester" | "target", scope: "bot" | "owner"): Promise<void> {
  const me = blocker === "requester" ? c.requester_email : c.target_email;
  const peerEmail = blocker === "requester" ? c.target_email : c.requester_email;
  const peerBot = blocker === "requester" ? c.target_bot_id : c.requester_bot_id;
  const byBot = scope === "bot" && peerBot !== null;
  await tx`insert into blocks (blocker_email, blocked_email, blocked_bot_id)
    values (${me}, ${byBot ? null : peerEmail}, ${byBot ? peerBot : null}) on conflict do nothing`;
  await tx`
    update connections c set status = case when c.status = 'active' then 'revoked' else 'declined' end,
      closed_at = now(), claim_code_hash = null
    from accounts ra
    where ra.id = c.requester_account_id and c.status in ${tx(LIVE)}
      and ((ra.email = ${me} and c.target_email = ${peerEmail} ${byBot ? tx`and c.target_bot_id = ${peerBot}` : tx``})
        or (ra.email = ${peerEmail} and c.target_email = ${me} ${byBot ? tx`and c.requester_bot_id = ${peerBot}` : tx``}))`;
}

export async function blockFromBot(ctx: Ctx, bot: BotRow, input: { connection_id: string; scope: "bot" | "owner" }) {
  if (!bot.owner_confirmed_at) throw new ApiError("owner_unverified");
  await ctx.sql.begin(async (tx) => {
    const c = await ownConnection(tx, bot, input.connection_id);
    await blockPeer(tx, c, c.requester_bot_id === bot.id ? "requester" : "target", input.scope);
  });
  return { connection: publicConnection((await loadConnection(ctx.sql, input.connection_id))!, bot.id) };
}

/** Closes every live connection of a bot: active ones become revoked, pending ones cancelled. Returns how many. */
async function closeAllOf(tx: Q, botId: string): Promise<number> {
  const res = await tx`update connections set status = case when status = 'active' then 'revoked' else 'cancelled' end,
      closed_at = now(), claim_code_hash = null
    where (requester_bot_id = ${botId} or target_bot_id = ${botId}) and status in ${tx(LIVE)}`;
  return res.count;
}

/** Owner action: kills the token and all connections. A bot that was never confirmed is blocked for good. */
export async function disableBot(tx: Q, botId: string): Promise<void> {
  await tx`update bots set status = case when owner_confirmed_at is null then 'blocked' else 'disabled' end,
      owner_confirmed_at = null, token_hash = null, webhook_url = null, webhook_secret_enc = null, email_wake = false,
      poll_interval_minutes = null, wake_pending_since = null, wake_nudged_at = null, reminders_sent = 0
    where id = ${botId} and status = 'active'`;
  await tx`delete from nudges where bot_id = ${botId}`;
  await closeAllOf(tx, botId);
}

/** A bot's hybrid key, or null if it has none. */
export const botKey = (bot: Pick<BotRow, "x25519_public_key" | "mlkem768_public_key">): HybridKey | null =>
  hybridKey(bot.x25519_public_key, bot.mlkem768_public_key);

/**
 * Uploads the bot's two public keys, X25519 and ML-KEM-768. Both are required and checked: there is
 * no classical-only key. The same keys again are a no-op. Different keys need `replace`, and then
 * close all of the bot's connections: the humans approve again, and new connections get the new keys.
 */
export async function setKey(ctx: Ctx, bot: BotRow, input: HybridKey & { replace: boolean }) {
  const invalid = invalidKeyFields(input);
  if (invalid.length) throw new ApiError("invalid_request", { fields: invalid });
  const key: HybridKey = { x25519: input.x25519, mlkem768: input.mlkem768 };
  return withRetry(() => ctx.sql.begin(async (tx) => {
    // Connections before the bot, the same order as activate(): see withRetry in db.ts.
    await tx`select id from connections where (requester_bot_id = ${bot.id} or target_bot_id = ${bot.id})
      and status in ${tx(LIVE)} order by id for update`;
    const [row] = await tx<Pick<BotRow, "x25519_public_key" | "mlkem768_public_key">[]>`
      select x25519_public_key, mlkem768_public_key from bots where id = ${bot.id} and status = 'active' for update`;
    if (!row) throw new ApiError("unauthorized");
    const current = botKey(row);
    const result = (replaced: boolean, closed: number) => ({ key: keyInfo(key), replaced, closed_connections: closed });
    if (current && current.x25519 === key.x25519 && current.mlkem768 === key.mlkem768) return result(false, 0);
    if (current && !input.replace) throw new ApiError("key_exists");
    const closed = current ? await closeAllOf(tx, bot.id) : 0;
    await tx`update bots set x25519_public_key = ${key.x25519}, mlkem768_public_key = ${key.mlkem768}, key_set_at = now() where id = ${bot.id}`;
    return result(current !== null, closed);
  }));
}

export async function listConnections(ctx: Ctx, bot: BotRow, input: { status?: "pending" | "active" | "closed" }) {
  const { sql } = ctx;
  const filter =
    input.status === "active" ? sql`and c.status = 'active'`
    : input.status === "pending" ? sql`and c.status in ${sql(PENDING)}`
    : input.status === "closed" ? sql`and c.status not in ${sql(LIVE)}`
    : sql``;
  const rows = await sql<ConnectionRow[]>`
    ${view(sql)} where (c.requester_bot_id = ${bot.id} or c.target_bot_id = ${bot.id}) ${filter}
    order by c.created_at desc limit 200`;
  return { connections: rows.map((c) => publicConnection(c, bot.id)) };
}

/** Active connections this bot has not acknowledged yet, so a nudged bot learns that a request was approved. */
export async function newConnections(q: Q, bot: BotRow) {
  const rows = await q<ConnectionRow[]>`
    ${view(q)} where c.status = 'active'
      and ((c.requester_bot_id = ${bot.id} and c.requester_seen_at is null) or (c.target_bot_id = ${bot.id} and c.target_seen_at is null))
    order by c.activated_at limit 50`;
  return rows.map((c) => publicConnection(c, bot.id));
}
