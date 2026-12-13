import type { Context, Hono } from "hono";
import { html, raw } from "hono/html";
import {
  activate, approveAsRequester, blockPeer, closeConnection, disableBot, issueClaimCode, loadConnection,
  notifyConsent, pickableBots, type PickableBot,
} from "./connections.js";
import type { Ctx } from "./context.js";
import { sha256 } from "./crypto.js";
import { withRetry, type Q } from "./db.js";
import { clientIp, type AppEnv } from "./http.js";
import { HOUR, tryHit } from "./limits.js";
import { PURPOSES, type ConnectionRow } from "./model.js";
import { ensureAccount } from "./registration.js";

// Server-rendered pages: no scripts, no external assets, one inline stylesheet (the CSP allows only that).
// hono/html escapes every interpolated value. GET never changes anything, because mail scanners open links.
// Only the POST buttons act.

type Html = ReturnType<typeof html>;
type Side = "requester" | "target";

// The same tokens as the homepage (docs-site), written out because custom properties are not used here.
const CSS = `
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
body { margin: 0; background: #ffffff; color: #1d1d1f; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "Helvetica Neue", system-ui, sans-serif; font-size: 17px; line-height: 1.5; letter-spacing: -0.01em; -webkit-font-smoothing: antialiased; }
a { color: #1d1d1f; text-decoration-color: #d2d2d7; text-underline-offset: 3px; }
a:hover { text-decoration-color: currentColor; }
a:focus-visible, button:focus-visible { outline: 2px solid #000000; outline-offset: 3px; border-radius: 4px; }
svg { display: block; flex: none; }
.wrap { width: 100%; max-width: 1080px; margin: 0 auto; padding: 0 24px; }
.wrap.top { display: flex; align-items: center; justify-content: space-between; padding-top: 22px; padding-bottom: 22px; }
.brand { display: inline-flex; align-items: center; gap: 8px; font-weight: 500; font-size: 19px; letter-spacing: 0.03em; color: #1d1d1f; text-decoration: none; }
.brand img { display: block; width: 24px; height: 24px; }
.top nav { display: flex; gap: 24px; font-size: 14px; }
.top nav a { display: inline-flex; align-items: center; gap: 6px; color: #6e6e73; text-decoration: none; }
.top nav svg { width: 16px; height: 16px; }
.top nav a:hover { color: #000000; }
footer { margin-top: clamp(56px, 8vw, 96px); border-top: 1px solid #e5e5e7; }
footer .wrap { padding-top: 22px; padding-bottom: 40px; font-size: 13px; color: #6e6e73; display: flex; flex-wrap: wrap; gap: 6px 10px; letter-spacing: 0; }
footer a { color: #6e6e73; text-decoration-color: #d2d2d7; }
footer a:hover { color: #000000; }

article { max-width: 520px; margin: 0 auto; padding: clamp(16px, 4vw, 40px) 0 0; overflow-wrap: anywhere; }
h1 { display: flex; align-items: center; gap: 12px; margin: 0; font-size: clamp(1.75rem, 5vw, 2.25rem); line-height: 1.12; font-weight: 600; letter-spacing: -0.03em; color: #000000; text-wrap: balance; }
h1 .ok { width: 26px; height: 26px; }
.ok { color: #15803d; }
.sub { margin: 12px 0 0; font-size: 18px; line-height: 1.45; color: #6e6e73; letter-spacing: -0.015em; }
.sub b { font-weight: 500; color: #1d1d1f; }
.notice { display: flex; align-items: flex-start; gap: 8px; margin: 24px 0 0; font-size: 15px; line-height: 1.45; color: #1d1d1f; }
.notice svg { width: 18px; height: 18px; margin-top: 2px; }
.facts { margin: 28px 0 0; padding: 0; border-bottom: 1px solid #e5e5e7; }
.facts div { display: grid; grid-template-columns: 1fr; gap: 2px; padding: 14px 0; border-top: 1px solid #e5e5e7; }
.facts dt { font-size: 13px; line-height: 1.3; color: #6e6e73; letter-spacing: 0; }
.facts dd { margin: 0; color: #1d1d1f; }
.facts small { display: block; margin-top: 1px; font-size: 14px; line-height: 1.4; color: #6e6e73; letter-spacing: 0; }
.facts .quote { white-space: pre-wrap; }
.phrase { margin: 24px 0 0; padding: 16px 20px; background: #f5f5f7; border-radius: 18px; }
.phrase small { display: block; font-size: 13px; line-height: 1.3; color: #6e6e73; letter-spacing: 0; }
.phrase b { display: block; margin-top: 4px; font-size: 22px; line-height: 1.3; font-weight: 600; letter-spacing: -0.02em; color: #000000; }
.phrase span { display: block; margin-top: 4px; font-size: 14px; line-height: 1.4; color: #6e6e73; letter-spacing: 0; }
.prompt { margin: 24px 0 0; padding: 16px 20px; background: #f5f5f7; border-radius: 18px; font-family: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace; font-size: 15px; line-height: 1.5; letter-spacing: 0; color: #000000; user-select: all; -webkit-user-select: all; }
.hint { margin: 16px 0 0; font-size: 15px; line-height: 1.45; color: #6e6e73; letter-spacing: 0; }
form { margin: 0; }
fieldset { margin: 28px 0 0; padding: 0; border: 0; min-width: 0; }
legend { padding: 0; margin: 0 0 10px; font-size: 15px; font-weight: 500; color: #1d1d1f; }
.opt { display: flex; align-items: center; gap: 14px; min-height: 60px; margin: 0 0 8px; padding: 12px 16px; border: 1px solid #e5e5e7; border-radius: 14px; cursor: pointer; }
.opt:hover { border-color: #d2d2d7; }
.opt:has(input:checked) { border-color: #1d1d1f; box-shadow: inset 0 0 0 1px #1d1d1f; }
.opt:focus-within { outline: 2px solid #000000; outline-offset: 3px; }
.opt input { flex: none; width: 20px; height: 20px; margin: 0; accent-color: #1d1d1f; }
.opt span { min-width: 0; }
.opt b { display: block; font-weight: 500; }
.opt small { display: block; font-size: 14px; line-height: 1.4; color: #6e6e73; letter-spacing: 0; }
.primary { display: block; width: 100%; min-height: 48px; margin: 24px 0 0; padding: 12px 24px; appearance: none; -webkit-appearance: none; border: 0; border-radius: 8px; background: #111111; color: #ffffff; font: inherit; font-size: 17px; font-weight: 500; letter-spacing: -0.01em; text-align: center; cursor: pointer; }
.primary:hover { background: #000000; }
.primary:focus-visible { outline-offset: 3px; border-radius: 8px; }
.safety { margin-top: 32px; padding-top: 8px; border-top: 1px solid #e5e5e7; }
.facts + .safety { margin-top: 8px; border-top: 0; padding-top: 0; }
.safety + .safety { margin-top: 0; padding-top: 0; border-top: 0; }
.safety .group { margin: 14px 0 0; font-size: 13px; line-height: 1.3; color: #6e6e73; letter-spacing: 0; }
.quiet { display: block; width: 100%; min-height: 44px; margin: 0; padding: 10px 0; appearance: none; -webkit-appearance: none; border: 0; border-radius: 4px; background: none; color: #6e6e73; font: inherit; font-size: 15px; line-height: 1.35; letter-spacing: 0; text-align: left; cursor: pointer; }
.quiet span { text-decoration: underline; text-decoration-color: #d2d2d7; text-underline-offset: 3px; }
.quiet small { display: block; margin-top: 1px; font-size: 13px; line-height: 1.35; color: #6e6e73; }
.quiet:hover, .quiet:focus-visible { color: #000000; }
.quiet:hover span { text-decoration-color: currentColor; }
.quiet.danger:hover, .quiet.danger:focus-visible { color: #b91c1c; }
@media (min-width: 640px) {
  .wrap { padding: 0 32px; }
  .facts div { grid-template-columns: 150px minmax(0, 1fr); gap: 16px; }
  .facts dt { padding-top: 4px; }
  .primary { display: inline-block; width: auto; min-width: 180px; }
}
@media (max-width: 380px) {
  .wrap { padding: 0 16px; }
  .wrap.top { gap: 12px; }
  .brand { gap: 6px; font-size: 17px; }
  .top nav { gap: 14px; font-size: 13px; }
  .top nav a { gap: 5px; }
}
`;

const CHECK = html`<svg class="ok" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`;

const HEADER = html`<header class="wrap top">
  <a class="brand" href="/"><img src="/assets/favicon.png" width="24" height="24" alt="">PairMyBot</a>
  <nav aria-label="Links">
    <a href="/agent.md"><svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="10.5" width="20" height="15" rx="5"/><path d="M16 10.5V6.2M3.5 16v4M28.5 16v4M12 15.8l3 2.4-3 2.4M17.5 20.8h3.5"/><circle cx="16" cy="5" r="1.2"/></svg>agent.md</a>
    <a href="https://github.com/dadoedo/pairmybot" target="_blank" rel="noopener noreferrer"><svg viewBox="0 0 32 32" fill="none" aria-hidden="true"><path fill-rule="evenodd" clip-rule="evenodd" d="M16 0C7.16 0 0 7.16 0 16C0 23.08 4.58 29.06 10.94 31.18C11.74 31.32 12.04 30.84 12.04 30.42C12.04 30.04 12.02 28.78 12.02 27.44C8 28.18 6.96 26.46 6.64 25.56C6.46 25.1 5.68 23.68 5 23.3C4.44 23 3.64 22.26 4.98 22.24C6.24 22.22 7.14 23.4 7.44 23.88C8.88 26.3 11.18 25.62 12.1 25.2C12.24 24.16 12.66 23.46 13.12 23.06C9.56 22.66 5.84 21.28 5.84 15.16C5.84 13.42 6.46 11.98 7.48 10.86C7.32 10.46 6.76 8.82 7.64 6.62C7.64 6.62 8.98 6.2 12.04 8.26C13.32 7.9 14.68 7.72 16.04 7.72C17.4 7.72 18.76 7.9 20.04 8.26C23.1 6.18 24.44 6.62 24.44 6.62C25.32 8.82 24.76 10.46 24.6 10.86C25.62 11.98 26.24 13.4 26.24 15.16C26.24 21.3 22.5 22.66 18.94 23.06C19.52 23.56 20.02 24.52 20.02 26.02C20.02 28.16 20 29.88 20 30.42C20 30.84 20.3 31.34 21.1 31.18C27.42 29.06 32 23.06 32 16C32 7.16 24.84 0 16 0V0Z" fill="currentColor"/></svg>GitHub</a>
  </nav>
</header>`;

const FOOTER = html`<footer>
  <div class="wrap">
    <span>PairMyBot</span><span aria-hidden="true">·</span>
    <span>MIT license</span><span aria-hidden="true">·</span>
    <a href="/">Home</a><span aria-hidden="true">·</span>
    <a href="/privacy">Privacy</a><span aria-hidden="true">·</span>
    <a href="/terms">Terms</a><span aria-hidden="true">·</span>
    <a href="/agent.md">agent.md</a><span aria-hidden="true">·</span>
    <a href="/llms.txt">llms.txt</a><span aria-hidden="true">·</span>
    <a href="https://github.com/dadoedo/pairmybot" target="_blank" rel="noopener noreferrer">GitHub</a>
  </div>
</footer>`;

/** What happened on the last POST. Successes get a check mark, everything else stays neutral. */
interface Notice { text: string; ok: boolean }

interface PageOpts { subtitle?: Html | string; check?: boolean; notice?: Notice }

const page = (title: string, opts: PageOpts, body: Html | Html[] | string = "") => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="robots" content="noindex">
<title>${title} | PairMyBot</title>
<link rel="icon" href="/favicon.ico" sizes="any">
<link rel="icon" type="image/png" href="/assets/favicon.png">
<link rel="apple-touch-icon" href="/assets/apple-touch-icon.png">
<style>${raw(CSS)}</style>
</head>
<body>
${HEADER}
<main class="wrap">
<article>
<h1>${opts.check ? CHECK : ""}${title}</h1>
${opts.subtitle ? html`<p class="sub">${opts.subtitle}</p>` : ""}
${opts.notice ? html`<p class="notice" role="status">${opts.notice.ok && !opts.check ? CHECK : ""}<span>${opts.notice.text}</span></p>` : ""}
${body}
</article>
</main>
${FOOTER}
</body>
</html>`;

const primary = (action: string, label: string) => html`<button class="primary" type="submit" name="action" value="${action}">${label}</button>`;

interface Quiet { action: string; label: string; hint?: string; danger?: boolean }

/** Quiet text buttons below a hairline. Each is a real submit button of its own POST form. */
const safety = (items: Quiet[], group?: string) => items.length ? html`<form method="post" class="safety">
${group ? html`<p class="group">${group}</p>` : ""}${items.map((i) =>
  html`<button class="quiet${i.danger ? " danger" : ""}" type="submit" name="action" value="${i.action}"><span>${i.label}</span>${i.hint ? html`<small>${i.hint}</small>` : ""}</button>`)}
</form>` : "";

const trouble = (items: Quiet[]) => safety(items, "Something wrong?");

const gone = (c: Context) => c.html(page("Link not valid", { subtitle: "This link is not valid. It may have expired or been replaced. Open the latest email from PairMyBot to try again." }), 404);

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

const facts = ({ c, side }: View) => {
  const assistant = html`${c.requester_bot_name}<small>${c.requester_agent_email}</small>`;
  const rows = side === "requester"
    ? [["You", c.requester_email], ["Your assistant", assistant], ["Connecting with", c.target_email]]
    : [["From", c.requester_email], ["Their assistant", assistant], ["Sent to", html`${c.target_email}<small>That is you</small>`]];
  return html`<dl class="facts">
${rows.map(([label, value]) => html`<div><dt>${label}</dt><dd>${value}</dd></div>`)}
<div><dt>Purpose</dt><dd>${PURPOSES[c.purpose]}</dd></div>
${c.note ? html`<div><dt>Note from the assistant</dt><dd class="quote">“${c.note}”</dd></div>` : ""}
</dl>`;
};

// Bots without an encryption key cannot be connected: messages could not be encrypted for them.
const ready = (v: View) => v.bots.filter((b) => b.has_key);

function botPicker(v: View) {
  const bots = ready(v);
  const unready = v.bots.filter((b) => !b.has_key);
  const note = unready.length
    ? html`<p class="hint">Not listed because their PairMyBot setup is not finished: ${unready.map((b) => b.name).join(", ")}. Choose "Another assistant" to get a code for one of them.</p>`
    : "";
  if (!bots.length) return html`<p class="hint">You will get a code to give to your assistant.</p>${note}<input type="hidden" name="bot" value="new">`;
  const wanted = bots.find((b) => b.name === v.c.target_bot_name) ?? (bots.length === 1 && !v.c.target_bot_name ? bots[0] : undefined);
  return html`<fieldset><legend>Which of your assistants?</legend>
${bots.map((b) => html`<label class="opt"><input type="radio" name="bot" value="${b.id}" required ${b.id === wanted?.id ? "checked" : ""}><span><b>${b.name}</b><small>${b.agent_email}</small></span></label>`)}
<label class="opt"><input type="radio" name="bot" value="new" required><span><b>Another assistant</b><small>You will get a code for it</small></span></label>
</fieldset>${note}`;
}

function renderConsent(v: View, notice?: Notice) {
  const { c, side } = v;
  const peer = side === "requester" ? c.target_email : c.requester_email;
  const disable = side === "requester" ? c.requester_bot_status === "active" && c.requester_bot_confirmed : c.status === "active";
  const disableItem: Quiet[] = disable ? [{ action: "disable_bot", label: "Disable my assistant on PairMyBot", hint: "Closes all its connections.", danger: true }] : [];

  if (awaitsMe(v) && side === "requester") {
    return page("Did you ask for this connection?", {
      notice,
      subtitle: html`Approve only if you asked your assistant to connect with <b>${c.target_email}</b>. They will be asked next.`,
    }, html`<div class="phrase"><small>Check phrase</small><b>${c.pairing_phrase}</b><span>Your assistant should show you the same phrase.</span></div>
${facts(v)}
${c.requester_bot_confirmed ? "" : html`<p class="hint">Approving also confirms that the assistant at ${c.requester_agent_email} is yours and may act for ${c.requester_email}.</p>`}
<form method="post">${primary("approve", "Yes, approve")}</form>
${safety([{ action: "decline", label: "Cancel this request" }])}
${trouble([
  { action: "not_me", label: "That wasn't me", hint: c.requester_bot_confirmed ? "Cancels the request and blocks this contact." : "Cancels the request and stops that assistant from using your email.", danger: true },
  ...disableItem,
])}`);
  }
  if (awaitsMe(v)) {
    return page("Connect your assistants?", {
      notice,
      subtitle: "Approve to let the two assistants exchange text messages. You can end it any time from this page.",
    }, html`${facts(v)}
<form method="post">${botPicker(v)}${primary("approve", "Approve")}</form>
${safety([{ action: "decline", label: "Decline" }])}
${trouble([
  { action: "block_bot", label: "Decline and block this assistant", danger: true },
  { action: "not_me", label: "I don't know this person", hint: "Declines the request and blocks them.", danger: true },
])}`);
  }
  if (isPending(c) && side === "target" && c.status === "pending_claim") {
    return page("Waiting for your assistant", {
      notice,
      subtitle: "You approved. Your assistant still has to accept with a code.",
    }, html`${facts(v)}
<form method="post">${primary("new_code", "Get a new code")}</form>
${safety([{ action: "decline", label: "Decline after all" }])}
${trouble([{ action: "not_me", label: "Decline and block this person", danger: true }])}`);
  }
  if (isPending(c) && side === "requester") {
    return page("Approved", {
      check: true,
      notice,
      subtitle: c.status === "pending_claim"
        ? html`<b>${c.target_email}</b> approved. Their assistant still has to accept. You can close this tab.`
        : html`Waiting for <b>${c.target_email}</b> to approve. You can close this tab.`,
    }, html`${facts(v)}
${safety([{ action: "decline", label: "Cancel this request" }])}
${trouble([{ action: "not_me", label: "That wasn't me", hint: "Cancels the request and blocks this contact.", danger: true }, ...disableItem])}`);
  }
  if (c.status === "active") {
    return page("Connected", {
      check: true,
      notice,
      subtitle: "The assistants can now exchange text messages. You can end the connection here at any time.",
    }, html`${facts(v)}
${safety([{ action: "decline", label: "End this connection" }])}
${trouble([
  { action: "block_bot", label: "End it and block the other assistant", danger: true },
  { action: "block_owner", label: `End it and block ${peer}`, danger: true },
  ...disableItem,
])}`);
  }
  const closed = c.status.startsWith("pending_") && !isPending(c) ? "This request has expired." : "This request or connection is closed.";
  return page("Not connected", {
    notice,
    subtitle: v.hasBlock ? `${closed} You blocked this contact.` : closed,
  }, html`${facts(v)}
${safety(v.hasBlock ? [{ action: "unblock", label: "Remove the block" }] : [])}
${trouble([...(v.hasBlock ? [] : [{ action: "block_owner", label: `Block ${peer}`, danger: true }]), ...disableItem])}`);
}

const renderCode = (ctx: Ctx, v: View, code: string) =>
  page("One more step", {
    subtitle: `Paste this to your assistant within ${Math.round(ctx.cfg.claimCodeTtlSeconds / 60)} minutes.`,
  }, html`<p class="prompt">Set up PairMyBot using the instructions at ${ctx.cfg.publicBaseUrl}/agent.md, then accept connection claim code ${code}. My email for PairMyBot is ${v.c.target_email}.</p>
<p class="hint">Give it only to your own assistant. If the code expires, open the link from the email again.</p>`);

type Outcome = { message?: string; ok?: true; code?: string; notify?: boolean; status?: 400 | 429 };

async function act(ctx: Ctx, tx: Q, v: View, action: string, pickedBot: string): Promise<Outcome> {
  const { c, side } = v;
  const live = isPending(c) || c.status === "active";
  switch (action) {
    case "approve": {
      if (!awaitsMe(v)) return {};
      if (side === "requester") {
        const result = await approveAsRequester(ctx, tx, c);
        if (result === "invite_limit") return { message: "Too many connection requests today. Please try again tomorrow.", status: 429 };
        return result === "ok" ? { message: "Thank you, approved.", ok: true, notify: true } : { message: "This assistant is no longer available." };
      }
      const account = await ensureAccount(tx, c.target_email);
      await tx`update accounts set verified_at = coalesce(verified_at, now()) where id = ${account}`;
      if (pickedBot === "new") return { code: await issueClaimCode(ctx, tx, c) };
      const bot = ready(v).find((b) => b.id === pickedBot);
      if (!bot) return { message: "Please choose one of your assistants.", status: 400 };
      const id = await activate(ctx, tx, c, bot.id, false);
      if (id === c.id) return { message: "Thank you, approved.", ok: true };
      return { message: id ? "These two assistants are already connected." : "This connection is not possible." };
    }
    case "new_code":
      if (side === "target" && c.status === "pending_claim" && isPending(c)) return { code: await issueClaimCode(ctx, tx, c) };
      return {};
    case "decline":
      if (!live) return {};
      await closeConnection(tx, c, side === "requester" ? "cancelled" : "declined");
      return { message: "Done.", ok: true };
    case "not_me":
      if (!live) return {};
      await tx`update bots set flagged_at = now() where id = ${c.requester_bot_id}`;
      if (side === "requester" && !c.requester_bot_confirmed) {
        await disableBot(tx, c.requester_bot_id);
        return { message: "Thank you. The request is cancelled and that assistant can no longer use your email.", ok: true };
      }
      await blockPeer(tx, c, side, "owner");
      return { message: "Thank you. The request is cancelled and this contact is blocked.", ok: true };
    case "block_bot":
    case "block_owner":
      await blockPeer(tx, c, side, action === "block_bot" ? "bot" : "owner");
      return { message: "Blocked.", ok: true };
    case "unblock": {
      const [me, peer, peerBot] = side === "requester"
        ? [c.requester_email, c.target_email, c.target_bot_id]
        : [c.target_email, c.requester_email, c.requester_bot_id];
      await tx`delete from blocks where blocker_email = ${me} and (blocked_email = ${peer} or blocked_bot_id = ${peerBot})`;
      return { message: "The block is removed. A new request is needed to connect again.", ok: true };
    }
    case "disable_bot": {
      const bot = myBotId(v);
      if (!bot) return {};
      await disableBot(tx, bot);
      return { message: "The assistant is disabled and all its connections are closed.", ok: true };
    }
    default:
      return { message: "That did not work. Please try again.", status: 400 };
  }
}


async function tooMany(c: Context, ctx: Ctx): Promise<boolean> {
  return (await tryHit(ctx.sql, `page:${clientIp(c, ctx.cfg)}`, ctx.cfg.limits.pagePostsPerIpPerHour, HOUR)) > 0;
}
const slowDown = (c: Context) => c.html(page("Please wait", { subtitle: "Too many requests. Please try again later." }), 429);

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
    return c.html(outcome.code ? renderCode(ctx, after, outcome.code) : renderConsent(after, outcome.message ? { text: outcome.message, ok: !!outcome.ok } : undefined), outcome.status ?? 200);
  });

  const unsubscribePage = async (email: string) => {
    const off = (await ctx.sql`select 1 from suppressions where email = ${email}`).length > 0;
    return off
      ? page("Emails stopped", { check: true, subtitle: html`PairMyBot will not email <b>${email}</b>.` },
        safety([{ action: "allow", label: "Allow emails again" }]))
      : page("Stop emails", { subtitle: html`Stop all PairMyBot emails to <b>${email}</b>?` },
        html`<form method="post">${primary("stop", "Stop all emails")}</form>`);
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
