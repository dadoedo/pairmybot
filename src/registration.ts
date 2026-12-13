import { logError, type Ctx } from "./context.js";
import { hashCode, randomCode, randomToken, sha256 } from "./crypto.js";
import type { Q } from "./db.js";
import { inboxKey } from "./emailaddr.js";
import { isSuppressed, sendRegistrationCode } from "./emails.js";
import { ApiError } from "./errors.js";
import { HOUR, hit } from "./limits.js";
import { PENDING, type BotRow } from "./model.js";

const MAX_CODE_ATTEMPTS = 5;

export const newBotToken = (): string => `pmb_${randomToken()}`;

export async function findBotByToken(q: Q, token: string): Promise<BotRow | undefined> {
  const [bot] = await q<BotRow[]>`
    select b.*, a.email as owner_email from bots b join accounts a on a.id = b.account_id
    where b.token_hash = ${sha256(token)} and b.status = 'active'`;
  return bot;
}

export async function ensureAccount(q: Q, email: string): Promise<string> {
  const [row] = await q<{ id: string }[]>`
    insert into accounts (email, inbox_key) values (${email}, ${inboxKey(email)})
    on conflict (email) do update set email = excluded.email returning id`;
  return row!.id;
}

export async function registerBot(ctx: Ctx, input: { agent_email: string; bot_name: string; owner_email: string }, ip: string) {
  const { cfg, sql } = ctx;
  if (inboxKey(input.agent_email) === inboxKey(input.owner_email)) throw new ApiError("owner_is_agent");
  const domain = input.agent_email.split("@")[1]!;
  if (cfg.agentEmailDomains.length && !cfg.agentEmailDomains.includes(domain)) throw new ApiError("agent_email_not_allowed");
  await hit(sql, `register-ip:${ip}`, cfg.limits.registerPerIpPerHour, HOUR);
  // Keyed on the mailbox, so plus tags cannot multiply the emails one inbox receives.
  await hit(sql, `register-agent:${inboxKey(input.agent_email)}`, cfg.limits.registerPerAgentPerHour, HOUR);

  // Every registration keeps its own code until it expires: starting another one does not invalidate
  // a code whose email is still on its way.
  const ttl = cfg.registrationCodeTtlSeconds;
  const code = randomCode();
  const [reg] = await sql<{ id: string }[]>`
    insert into registrations (agent_email, bot_name, owner_email, code_hash, expires_at)
    values (${input.agent_email}, ${input.bot_name}, ${input.owner_email}, ${hashCode(cfg.encryptionKey, code)},
            now() + make_interval(secs => ${ttl}))
    returning id`;
  if (!(await isSuppressed(sql, input.agent_email))) {
    try {
      await sendRegistrationCode(ctx, input.agent_email, reg!.id, code);
    } catch (err) {
      logError("registration-email", err);
      throw new ApiError("email_unavailable");
    }
  }
  return { registration_id: reg!.id, code_sent_to: "agent_inbox" as const, expires_in_seconds: ttl };
}

/**
 * Proves control of the agent inbox and issues a token. Running it again for a known inbox is the
 * recovery path: the bot keeps its identity and connections, and the old token stops working.
 */
export async function verifyBot(ctx: Ctx, input: { registration_id: string; code: string }, ip: string) {
  const { cfg, sql } = ctx;
  await hit(sql, `verify-ip:${ip}`, cfg.limits.verifyPerIpPerHour, HOUR);
  // The attempt is counted in its own statement so that a failure cannot roll it back.
  const [reg] = await sql<{ agent_email: string; bot_name: string; owner_email: string; code_hash: string }[]>`
    update registrations set attempts = attempts + 1
    where id = ${input.registration_id} and used_at is null and expires_at > now() and attempts < ${MAX_CODE_ATTEMPTS}
    returning agent_email, bot_name, owner_email, code_hash`;
  if (!reg || reg.code_hash !== hashCode(cfg.encryptionKey, input.code)) throw new ApiError("invalid_code");

  return sql.begin(async (tx) => {
    const used = await tx`update registrations set used_at = now() where id = ${input.registration_id} and used_at is null`;
    if (used.count === 0) throw new ApiError("invalid_code");
    await tx`select pg_advisory_xact_lock(hashtextextended(${"agent:" + reg.agent_email}, 0))`;

    // A human's verified address must not become an agent inbox: consent emails would reach a bot.
    const humans = await tx`select 1 from accounts where verified_at is not null and inbox_key = ${inboxKey(reg.agent_email)} limit 1`;
    if (humans.length) throw new ApiError("agent_email_not_allowed");

    const accountId = await ensureAccount(tx, reg.owner_email);
    const token = newBotToken();
    const [existing] = await tx<BotRow[]>`
      select b.*, a.email as owner_email from bots b join accounts a on a.id = b.account_id
      where b.agent_email = ${reg.agent_email} for update of b`;

    let name = reg.bot_name;
    let confirmed = false;
    if (!existing) {
      await tx`insert into bots (account_id, agent_email, agent_inbox_key, name, token_hash)
        values (${accountId}, ${reg.agent_email}, ${inboxKey(reg.agent_email)}, ${name}, ${sha256(token)})`;
    } else if (existing.status === "blocked") {
      throw new ApiError("bot_disabled");
    } else if (existing.account_id === accountId && existing.status === "active") {
      name = existing.name;
      confirmed = existing.owner_confirmed_at !== null;
      await tx`update bots set token_hash = ${sha256(token)} where id = ${existing.id}`;
    } else if (existing.owner_confirmed_at) {
      throw new ApiError("owner_mismatch");
    } else {
      // Never confirmed (e.g. a typo in owner_email), or disabled by its owner: start over unconfirmed.
      await tx`update connections set status = 'cancelled', closed_at = now()
        where requester_bot_id = ${existing.id} and status in ${tx(PENDING)}`;
      await tx`update bots set account_id = ${accountId}, name = ${name}, status = 'active', token_hash = ${sha256(token)}
        where id = ${existing.id}`;
    }
    return { token, bot: { name, agent_email: reg.agent_email, owner_email: reg.owner_email, owner_verified: confirmed } };
  });
}

export async function rotateToken(ctx: Ctx, bot: BotRow) {
  const token = newBotToken();
  await ctx.sql`update bots set token_hash = ${sha256(token)} where id = ${bot.id} and status = 'active'`;
  return { token };
}

/** Called only as the result of the owner's own action (consent click or claim code). */
export async function confirmBot(tx: Q, botId: string, accountId: string): Promise<boolean> {
  await tx`select 1 from accounts where id = ${accountId} for no key update`;
  await tx`update accounts set verified_at = coalesce(verified_at, now()) where id = ${accountId}`;
  const [bot] = await tx<{ name: string; owner_confirmed_at: Date | null }[]>`
    select name, owner_confirmed_at from bots where id = ${botId} and account_id = ${accountId} and status = 'active' for no key update`;
  if (!bot) return false;
  if (bot.owner_confirmed_at) return true;
  const taken = new Set((await tx<{ name: string }[]>`
    select name from bots where account_id = ${accountId} and owner_confirmed_at is not null and status = 'active'`).map((r) => r.name));
  let name = bot.name;
  for (let n = 2; taken.has(name); n++) name = `${bot.name.slice(0, 28)}-${n}`;
  await tx`update bots set owner_confirmed_at = now(), name = ${name} where id = ${botId}`;
  return true;
}
