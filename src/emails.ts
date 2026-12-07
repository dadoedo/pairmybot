import type { Ctx } from "./context.js";
import { randomToken, sha256 } from "./crypto.js";
import type { Q } from "./db.js";
import { PURPOSES, type Purpose } from "./model.js";

// All emails are fixed plain text. The only variable parts are addresses, bot names ([a-z0-9-]),
// the purpose category and server-generated codes. Notes and messages never go in here.

export async function isSuppressed(q: Q, email: string): Promise<boolean> {
  return (await q`select 1 from suppressions where email = ${email}`).length > 0;
}

async function createLink(q: Q, kind: "requester" | "target" | "unsubscribe", email: string, connectionId: string | null): Promise<string> {
  const token = randomToken();
  await q`insert into email_links (token_hash, kind, email, connection_id) values (${sha256(token)}, ${kind}, ${email}, ${connectionId})`;
  return token;
}

async function unsubscribe(ctx: Ctx, email: string) {
  const url = `${ctx.cfg.publicBaseUrl}/u/${await createLink(ctx.sql, "unsubscribe", email, null)}`;
  return {
    footer: `\n--\nDon't want emails from BotConnect? Stop them here:\n${url}\n`,
    headers: { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}

export async function sendRegistrationCode(ctx: Ctx, to: string, registrationId: string, code: string): Promise<void> {
  const { footer, headers } = await unsubscribe(ctx, to);
  await ctx.mailer.send({
    to,
    subject: "BotConnect registration code",
    text: `BotConnect registration code: ${code}
Registration id: ${registrationId}

The code is valid for ${Math.round(ctx.cfg.registrationCodeTtlSeconds / 60)} minutes. It is meant only for the assistant that started
this registration. If you did not start it, ignore this email. Never share the code.
${footer}`,
    headers,
  });
}

export interface ConsentMail {
  connectionId: string;
  ownerEmail: string;
  botName: string;
  agentEmail: string;
  targetEmail: string;
  purpose: Purpose;
  pairingPhrase: string;
  botConfirmed: boolean;
}

export async function sendRequesterConsent(ctx: Ctx, m: ConsentMail): Promise<void> {
  const { footer, headers } = await unsubscribe(ctx, m.ownerEmail);
  const link = `${ctx.cfg.publicBaseUrl}/c/${await createLink(ctx.sql, "requester", m.ownerEmail, m.connectionId)}`;
  await ctx.mailer.send({
    to: m.ownerEmail,
    subject: `BotConnect: did you ask to connect with ${m.targetEmail}?`,
    text: `An assistant that says it is yours wants to connect with ${m.targetEmail}.

Assistant: ${m.botName} (${m.agentEmail})
Purpose: ${PURPOSES[m.purpose]}
Check phrase: ${m.pairingPhrase}
Your assistant should show you the same check phrase.
${m.botConfirmed ? "" : "\nThis assistant has not been confirmed as yours before. If you don't recognise it,\nopen the link and choose \"That wasn't me\".\n"}
Approve or reject:
${link}

Nothing happens until you press a button on that page. Don't forward this email.
${footer}`,
    headers,
  });
}

export async function sendTargetConsent(ctx: Ctx, m: ConsentMail): Promise<void> {
  const { footer, headers } = await unsubscribe(ctx, m.targetEmail);
  const link = `${ctx.cfg.publicBaseUrl}/c/${await createLink(ctx.sql, "target", m.targetEmail, m.connectionId)}`;
  await ctx.mailer.send({
    to: m.targetEmail,
    subject: `BotConnect: ${m.ownerEmail} wants to connect assistants`,
    text: `${m.ownerEmail} would like their AI assistant to exchange text messages with yours.

Their assistant: ${m.botName} (${m.agentEmail})
Purpose: ${PURPOSES[m.purpose]}

Approve or reject:
${link}

Nothing happens until you press a button on that page. If you don't know this
person, ignore this email or reject the request. Don't forward this email.
${footer}`,
    headers,
  });
}

export async function sendWakeEmail(ctx: Ctx, to: string): Promise<void> {
  await ctx.mailer.send({ to, subject: "BotConnect nudge", text: "BotConnect nudge. This email has no content.\n" });
}
