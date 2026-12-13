import type { Context, Hono } from "hono";
import { html } from "hono/html";
import {
  activate, approveAsRequester, blockPeer, closeConnection, disableBot, issueClaimCode, loadConnection,
  notifyConsent, pickableBots, type PickableBot,
} from "./connections.js";
import type { Ctx } from "./context.js";
import { sha256 } from "./crypto.js";
import type { Q } from "./db.js";
import { clientIp, type AppEnv } from "./http.js";
import { HOUR, tryHit } from "./limits.js";
import { PURPOSES, type ConnectionRow } from "./model.js";
import { ensureAccount } from "./registration.js";

// Plain pages on purpose: no scripts, no assets. hono/html escapes every interpolated value.
// GET never changes anything, because mail scanners open links. Only the POST buttons act.

type Html = ReturnType<typeof html>;
type Side = "requester" | "target";

const page = (title: string, body: Html | Html[]) => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta name="robots" content="noindex">
<title>${title}</title>
<style>body { font-family: 'Times New Roman', Times, serif; max-width: 600px; margin: 2em auto; text-align: center; }</style>
</head>
<body>
<h1>${title}</h1>
${body}
</body>
</html>`;

const button = (action: string, label: string) =>
  html`<form method="post"><p><button name="action" value="${action}">${label}</button></p></form>`;

const gone = (c: Context) => c.html(page("Link not valid", html`<p>This link is not valid.</p>`), 404);

interface Link { kind: Side | "unsubscribe"; email: string; connection_id: string | null }

async function findLink(q: Q, token: string): Promise<Link | undefined> {
  const [link] = await q<Link[]>`select kind, email, connection_id from email_links where token_hash = ${sha256(token)}`;
  return link;
}

interface View { c: ConnectionRow; side: Side; bots: PickableBot[]; hasBlock: boolean }

const myBotId = (v: Pick<View, "c" | "side">) => (v.side === "requester" ? v.c.requester_bot_id : v.c.target_bot_id);
const isPending = (c: ConnectionRow) => c.status.startsWith("pending_") && c.expires_at > new Date();
const awaitsMe = (v: Pick<View, "c" | "side">) => isPending(v.c) && v.c.status === `pending_${v.side}`;

async function loadView(q: Q, side: Side, connectionId: string, lock = false): Promise<View | undefined> {
  const c = await loadConnection(q, connectionId, lock);
  if (!c) return;
  const [me, peer, peerBot] = side === "requester"
    ? [c.requester_email, c.target_email, c.target_bot_id]
    : [c.target_email, c.requester_email, c.requester_bot_id];
  const blocks = await q`select 1 from blocks where blocker_email = ${me} and (blocked_email = ${peer} or blocked_bot_id = ${peerBot})`;
  return { c, side, bots: side === "target" ? await pickableBots(q, c.target_email) : [], hasBlock: blocks.length > 0 };
}

const facts = ({ c, side }: View) => html`
<p>Person: ${c.requester_email}${side === "requester" ? " (you)" : ""}<br>
Their assistant: ${c.requester_bot_name}<br>
Assistant's email: ${c.requester_agent_email}<br>
Wants to connect with: ${c.target_email}${side === "target" ? " (you)" : ""}<br>
Purpose: ${PURPOSES[c.purpose]}${c.note ? html`<br>
Note written by the assistant: "${c.note}"` : ""}</p>`;

// Bots without an encryption key cannot be connected: messages could not be encrypted for them.
const ready = (v: View) => v.bots.filter((b) => b.has_key);

function botPicker(v: View) {
  const bots = ready(v);
  const unready = v.bots.filter((b) => !b.has_key);
  const note = unready.length
    ? html`<p>Not listed because their PairMyBot setup is not finished: ${unready.map((b) => b.name).join(", ")}. Choose "Another assistant" to get a code for one of them.</p>`
    : "";
  if (!bots.length) return html`${note}<input type="hidden" name="bot" value="new">`;
  const wanted = bots.find((b) => b.name === v.c.target_bot_name) ?? (bots.length === 1 && !v.c.target_bot_name ? bots[0] : undefined);
  return html`<p>Which of your assistants should be connected?</p>
${bots.map((b) => html`<p><label><input type="radio" name="bot" value="${b.id}" required ${b.id === wanted?.id ? "checked" : ""}> ${b.name} (${b.agent_email})</label></p>`)}
<p><label><input type="radio" name="bot" value="new" required> Another assistant (you will get a code for it)</label></p>${note}`;
}

function renderConsent(v: View, message?: string) {
  const { c, side } = v;
  const peer = side === "requester" ? c.target_email : c.requester_email;
  const say = message ? html`<p><b>${message}</b></p>` : html``;
  const disable = side === "requester" ? c.requester_bot_status === "active" && c.requester_bot_confirmed : c.status === "active";

  if (awaitsMe(v) && side === "requester") {
    return page("Did you ask for this connection?", html`${say}${facts(v)}
<p>Check phrase: <b>${c.pairing_phrase}</b><br>Your assistant should show you the same phrase.</p>
${c.requester_bot_confirmed ? "" : html`<p>Approving also confirms that the assistant at ${c.requester_agent_email} is yours and may act for ${c.requester_email}.</p>`}
<p>If you approve, ${c.target_email} will be asked too. The assistants can then exchange text messages.</p>
${button("approve", "Yes, approve")}
${button("decline", "Cancel this request")}
${button("not_me", "That wasn't me")}
${disable ? button("disable_bot", "Disable this assistant on PairMyBot") : ""}`);
  }
  if (awaitsMe(v)) {
    return page("Connect your assistants?", html`${say}${facts(v)}
<p>If you approve, the two assistants can exchange text messages. You can end this at any time from this page.</p>
<form method="post">${botPicker(v)}<p><button name="action" value="approve">Approve</button></p></form>
${button("decline", "Decline")}
${button("block_bot", "Decline and block this assistant")}
${button("not_me", "That wasn't me / I don't know this person (decline and block)")}`);
  }
  if (isPending(c) && side === "target" && c.status === "pending_claim") {
    return page("Waiting for your assistant", html`${say}${facts(v)}
<p>You approved. Your assistant still has to accept with a code.</p>
${button("new_code", "Get a new code")}
${button("decline", "Decline after all")}
${button("not_me", "Decline and block this person")}`);
  }
  if (isPending(c) && side === "requester") {
    return page("Approved", html`${say}${facts(v)}
<p>Waiting for ${c.target_email}. You can close this page.</p>
${button("decline", "Cancel this request")}
${button("not_me", "That wasn't me (cancel and block this contact)")}
${disable ? button("disable_bot", "Disable my assistant on PairMyBot") : ""}`);
  }
  if (c.status === "active") {
    return page("Connected", html`${say}${facts(v)}
<p>The assistants are connected. You can close this page, or come back to it to end the connection.</p>
${button("decline", "End this connection")}
${button("block_bot", "End it and block the other assistant")}
${button("block_owner", `End it and block ${peer}`)}
${disable ? button("disable_bot", "Disable my assistant on PairMyBot") : ""}`);
  }
  return page("Not connected", html`${say}${facts(v)}
<p>${c.status.startsWith("pending_") && !isPending(c) ? "This request has expired." : "This request or connection is closed."}</p>
${v.hasBlock ? html`<p>You blocked this contact.</p>${button("unblock", "Remove the block")}` : button("block_owner", `Block ${peer}`)}
${disable ? button("disable_bot", "Disable my assistant on PairMyBot") : ""}`);
}

const renderCode = (ctx: Ctx, v: View, code: string) =>
  page("One more step", html`
<p>Paste this to your assistant within ${Math.round(ctx.cfg.claimCodeTtlSeconds / 60)} minutes:</p>
<p><b>Set up PairMyBot using the instructions at ${ctx.cfg.publicBaseUrl}/agent.md, then accept connection claim code ${code}. My email for PairMyBot is ${v.c.target_email}.</b></p>
<p>Give it only to your own assistant. If the code expires, open the link from the email again.</p>`);

type Outcome = { message?: string; code?: string; notify?: boolean; status?: 400 | 429 };

async function act(ctx: Ctx, tx: Q, v: View, action: string, pickedBot: string): Promise<Outcome> {
  const { c, side } = v;
  const live = isPending(c) || c.status === "active";
  switch (action) {
    case "approve": {
      if (!awaitsMe(v)) return {};
      if (side === "requester") {
        const result = await approveAsRequester(ctx, tx, c);
        if (result === "invite_limit") return { message: "Too many connection requests today. Please try again tomorrow.", status: 429 };
        return result === "ok" ? { message: "Thank you, approved.", notify: true } : { message: "This assistant is no longer available." };
      }
      const account = await ensureAccount(tx, c.target_email);
      await tx`update accounts set verified_at = coalesce(verified_at, now()) where id = ${account}`;
      if (pickedBot === "new") return { code: await issueClaimCode(ctx, tx, c) };
      const bot = ready(v).find((b) => b.id === pickedBot);
      if (!bot) return { message: "Please choose one of your assistants.", status: 400 };
      const id = await activate(ctx, tx, c, bot.id, false);
      if (id === c.id) return { message: "Thank you, approved." };
      return { message: id ? "These two assistants are already connected." : "This connection is not possible." };
    }
    case "new_code":
      if (side === "target" && c.status === "pending_claim" && isPending(c)) return { code: await issueClaimCode(ctx, tx, c) };
      return {};
    case "decline":
      if (!live) return {};
      await closeConnection(tx, c, side === "requester" ? "cancelled" : "declined");
      return { message: "Done." };
    case "not_me":
      if (!live) return {};
      await tx`update bots set flagged_at = now() where id = ${c.requester_bot_id}`;
      if (side === "requester" && !c.requester_bot_confirmed) {
        await disableBot(tx, c.requester_bot_id);
        return { message: "Thank you. The request is cancelled and that assistant can no longer use your email." };
      }
      await blockPeer(tx, c, side, "owner");
      return { message: "Thank you. The request is cancelled and this contact is blocked." };
    case "block_bot":
    case "block_owner":
      await blockPeer(tx, c, side, action === "block_bot" ? "bot" : "owner");
      return { message: "Blocked." };
    case "unblock": {
      const [me, peer, peerBot] = side === "requester"
        ? [c.requester_email, c.target_email, c.target_bot_id]
        : [c.target_email, c.requester_email, c.requester_bot_id];
      await tx`delete from blocks where blocker_email = ${me} and (blocked_email = ${peer} or blocked_bot_id = ${peerBot})`;
      return { message: "The block is removed. A new request is needed to connect again." };
    }
    case "disable_bot": {
      const bot = myBotId(v);
      if (!bot) return {};
      await disableBot(tx, bot);
      return { message: "The assistant is disabled and all its connections are closed." };
    }
    default:
      return { status: 400 };
  }
}

/** Two owners and their bots can touch the same rows at once; a deadlock victim is simply run again. */
async function withRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if ((err as { code?: string }).code !== "40P01" || attempt === 3) throw err;
    }
  }
}

async function tooMany(c: Context, ctx: Ctx): Promise<boolean> {
  return (await tryHit(ctx.sql, `page:${clientIp(c, ctx.cfg)}`, ctx.cfg.limits.pagePostsPerIpPerHour, HOUR)) > 0;
}
const slowDown = (c: Context) => c.html(page("Please wait", html`<p>Too many requests. Please try again later.</p>`), 429);

export function mountPages(app: Hono<AppEnv>, ctx: Ctx): void {
  app.get("/c/:token", async (c) => {
    const link = await findLink(ctx.sql, c.req.param("token"));
    if (!link?.connection_id || link.kind === "unsubscribe") return gone(c);
    return c.html(renderConsent((await loadView(ctx.sql, link.kind, link.connection_id))!));
  });

  app.post("/c/:token", async (c) => {
    if (await tooMany(c, ctx)) return slowDown(c);
    const link = await findLink(ctx.sql, c.req.param("token"));
    if (!link?.connection_id || link.kind === "unsubscribe") return gone(c);
    const { kind, connection_id: id } = link;
    const form = await c.req.parseBody();
    const outcome = await withRetry(() => ctx.sql.begin(async (tx) =>
      act(ctx, tx, (await loadView(tx, kind, id, true))!, String(form.action ?? ""), String(form.bot ?? ""))));
    if (outcome.notify) ctx.defer(() => notifyConsent(ctx, id));
    const after = (await loadView(ctx.sql, kind, id))!;
    return c.html(outcome.code ? renderCode(ctx, after, outcome.code) : renderConsent(after, outcome.message), outcome.status ?? 200);
  });

  const unsubscribePage = async (email: string) => {
    const off = (await ctx.sql`select 1 from suppressions where email = ${email}`).length > 0;
    return off
      ? page("Emails stopped", html`<p>PairMyBot will not email ${email}.</p>${button("allow", "Allow emails again")}`)
      : page("Stop emails", html`<p>Stop all PairMyBot emails to ${email}?</p>${button("stop", "Don't contact me again")}`);
  };

  app.get("/u/:token", async (c) => {
    const link = await findLink(ctx.sql, c.req.param("token"));
    return link?.kind === "unsubscribe" ? c.html(await unsubscribePage(link.email)) : gone(c);
  });

  // Mail clients also POST here for one-click unsubscribe (RFC 8058), so anything but "allow" means stop.
  app.post("/u/:token", async (c) => {
    if (await tooMany(c, ctx)) return slowDown(c);
    const link = await findLink(ctx.sql, c.req.param("token"));
    if (link?.kind !== "unsubscribe") return gone(c);
    if ((await c.req.parseBody()).action === "allow") await ctx.sql`delete from suppressions where email = ${link.email}`;
    else await ctx.sql`insert into suppressions (email) values (${link.email}) on conflict do nothing`;
    return c.html(await unsubscribePage(link.email));
  });
}
