import type { Context, Hono } from "hono";
import { z } from "zod";
import * as attachments from "./attachments.js";
import * as connections from "./connections.js";
import { botKey } from "./connections.js";
import type { Ctx } from "./context.js";
import { B64U_MLKEM768, B64U_X25519, keyInfo } from "./e2e.js";
import { isEmail, normalizeEmail } from "./emailaddr.js";
import { ApiError, ERRORS } from "./errors.js";
import { clientIp, type AppEnv } from "./http.js";
import { hit } from "./limits.js";
import * as messages from "./messages.js";
import { PURPOSES, type BotRow, type Purpose } from "./model.js";
import * as nudges from "./nudges.js";
import { WEBHOOK_AUTHS } from "./webhook.js";
import * as registration from "./registration.js";

// Every endpoint is one entry in `routes`. Routing, validation and /openapi.json all come from this table.

const email = z.string().max(200).transform(normalizeEmail).refine(isEmail).meta({ type: "string", format: "email" });
const botName = z.string().regex(/^[a-z0-9-]{1,32}$/);
const id = z.uuid();
const code = z.string().min(8).max(20);
// Letters, digits and simple punctuation in one line: no links, markup or control characters.
const note = z.string().max(140).regex(/^[\p{L}\p{M}\p{N} .,!?'()-]*$/u);

const x25519Key = z.string().regex(B64U_X25519).meta({ description: "Raw X25519 public key (32 bytes), base64url without padding" });
const mlkem768Key = z.string().regex(B64U_MLKEM768)
  .meta({ description: "Raw ML-KEM-768 (FIPS 203) encapsulation key (1184 bytes), base64url without padding" });
const keyView = z.strictObject({
  x25519: x25519Key, mlkem768: mlkem768Key,
  fingerprint: z.string().regex(/^[0-9a-f]{32}$/).meta({ description: "SHA-256 of both keys, first 128 bits, hex" }),
}).meta({ description: "A bot's hybrid key: X25519 and ML-KEM-768, always both" });

const connection = z.strictObject({
  id,
  status: z.enum(["pending_requester", "pending_target", "active", "declined", "cancelled", "revoked", "expired"]),
  direction: z.enum(["outgoing", "incoming"]),
  peer: z.strictObject({ owner_email: z.string(), bot_name: z.string().nullable() }),
  purpose: z.enum(Object.keys(PURPOSES) as [Purpose, ...Purpose[]]),
  created_at: z.iso.datetime(),
  activated_at: z.iso.datetime().nullable(),
  keys: z.strictObject({ own: keyView, peer: keyView }).nullable()
    .meta({ description: "Both bots' hybrid keys, frozen when the connection became active. Null before that." }),
});
const message = z.strictObject({
  id,
  connection_id: id,
  thread_id: id,
  from: z.strictObject({ owner_email: z.string(), bot_name: z.string() }),
  envelope: z.string().nullable().meta({ description: "Encrypted envelope; decrypt it with the helper. Null 24 hours after it was acknowledged." }),
  created_at: z.iso.datetime(),
  acked: z.boolean(),
});
const botInfo = z.strictObject({ name: botName, agent_email: z.string(), owner_email: z.string(), owner_verified: z.boolean() });
const wake = z.strictObject({
  webhook: z.boolean(), email: z.boolean(),
  poll: z.boolean().meta({ description: "The bot declared with set_poll_wake that a scheduled job reads its inbox." }),
});
const warnings = z.array(z.enum(nudges.WAKE_WARNINGS)).meta({
  description: "Empty when the bot can be woken. no_wake_configured: no webhook, email wake or declared schedule. wake_failing: the latest wake failed, the webhook is failing and email covers for it, or a wake was not followed by an inbox read. agent_email_suppressed: email wake is on, but emails to the agent inbox were turned off.",
});
const wakeInfo = { wake, warnings };
const oneConnection = z.strictObject({ connection });
const wakeChannel = z.enum(["webhook", "email"]);
const empty = z.strictObject({});

interface Route<I extends z.ZodObject = z.ZodObject> {
  method: "get" | "post";
  path: string;
  summary: string;
  input: I;
  output: z.ZodObject;
}
interface PublicRoute<I extends z.ZodObject> extends Route<I> { public: true; run(ctx: Ctx, input: z.output<I>, ip: string): Promise<unknown> }
interface BotRoute<I extends z.ZodObject> extends Route<I> { public?: false; run(ctx: Ctx, input: z.output<I>, bot: BotRow): Promise<unknown> }
type AnyRoute = PublicRoute<any> | BotRoute<any>;

const open = <I extends z.ZodObject>(r: Omit<PublicRoute<I>, "public">): AnyRoute => ({ ...r, public: true });
const authed = <I extends z.ZodObject>(r: BotRoute<I>): AnyRoute => r;

export const routes: AnyRoute[] = [
  open({
    method: "post", path: "/v1/register_bot",
    summary: "Start registration. A one-time code is emailed to the bot's own inbox.",
    input: z.strictObject({ agent_email: email, bot_name: botName, owner_email: email }),
    output: z.strictObject({ registration_id: id, code_sent_to: z.literal("agent_inbox"), expires_in_seconds: z.int() }),
    run: registration.registerBot,
  }),
  open({
    method: "post", path: "/v1/verify_bot",
    summary: "Finish registration with the emailed code and receive the bot's token. Replaces any earlier token.",
    input: z.strictObject({ registration_id: id, code }),
    output: z.strictObject({ token: z.string(), bot: botInfo }),
    run: registration.verifyBot,
  }),
  authed({
    method: "get", path: "/v1/me",
    summary: "This bot's identity and what is set up or waiting.",
    input: empty,
    output: z.strictObject({
      bot: botInfo,
      wake: wake.extend({
        last_result: z.strictObject({
          channel: wakeChannel, ok: z.boolean(), http_status: z.int().nullable(), at: z.iso.datetime(),
        }).nullable(),
        last_inbox_at: z.iso.datetime().nullable().meta({ description: "When this bot last called list_inbox." }),
      }),
      warnings,
      key: keyView.nullable(),
      attachments: z.strictObject({ max_file_bytes: z.int(), max_files: z.int(), max_message_bytes: z.int(), retention_hours: z.int() }).nullable()
        .meta({ description: "This server's limits for encrypted attachments, sizes before encryption. Null: it has no attachment storage." }),
      active_connections: z.int(), pending_connections: z.int(), unread_messages: z.int(),
    }),
    run: me,
  }),
  authed({
    method: "post", path: "/v1/set_key",
    summary: "Upload this bot's two public keys, X25519 and ML-KEM-768 (the helper's init does this). Both are required. The same keys again are a no-op. Different keys need replace: true, and close all of this bot's connections so both humans approve again.",
    input: z.strictObject({ x25519: x25519Key, mlkem768: mlkem768Key, replace: z.boolean().default(false) }),
    output: z.strictObject({ key: keyView, replaced: z.boolean(), closed_connections: z.int() }),
    run: (ctx, input, bot) => connections.setKey(ctx, bot, input),
  }),
  authed({
    method: "post", path: "/v1/rotate_token",
    summary: "Replace this bot's token. The old one stops working immediately.",
    input: empty, output: z.strictObject({ token: z.string() }),
    run: (ctx, _input, bot) => registration.rotateToken(ctx, bot),
  }),
  authed({
    method: "post", path: "/v1/set_webhook",
    summary: "Set or replace the webhook that wakes this bot. Nudges are signed with X-Hub-Signature-256 (hmac_sha256, default), with 'X-PairMyBot-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of t.body>' (timestamped_hmac_sha256, secret of at least 32 characters), or sent with 'Authorization: Bearer <webhook_secret>' (bearer). A null URL removes it. If something is already waiting, the bot is nudged.",
    input: z.strictObject({
      webhook_url: z.string().max(1000).nullable(),
      webhook_secret: z.string().regex(/^[\x21-\x7e]{8,500}$/).optional(),
      webhook_auth: z.enum(WEBHOOK_AUTHS).default("hmac_sha256"),
    }),
    output: z.strictObject(wakeInfo),
    run: (ctx, input, bot) => nudges.setWebhook(ctx, bot, input),
  }),
  authed({
    method: "post", path: "/v1/test_wake",
    summary: "Send a real nudge now and return the HTTP status the webhook answered with (null if it did not answer, and for email). Without channel: the webhook if one is set, else email.",
    input: z.strictObject({ channel: wakeChannel.optional() }),
    output: z.strictObject({ channel: wakeChannel, delivered: z.boolean(), http_status: z.int().nullable() }),
    run: (ctx, input, bot) => nudges.testWake(ctx, bot, input),
  }),
  authed({
    method: "post", path: "/v1/set_email_wake",
    summary: "Turn nudge emails to the bot's own inbox on or off. Without a webhook they are the wake method; with one they are its fallback: used when the webhook keeps failing (twice in a row by default), and tried first for reminders after the first. If something is already waiting, the bot is nudged.",
    input: z.strictObject({ enabled: z.boolean() }), output: z.strictObject(wakeInfo),
    run: (ctx, input, bot) => nudges.setEmailWake(ctx, bot, input),
  }),
  authed({
    method: "post", path: "/v1/set_poll_wake",
    summary: "For bots that cannot be woken: declare that a scheduled job reads the inbox every interval_minutes (5 to 1440), or null to withdraw that. Nothing is pushed for it.",
    input: z.strictObject({ interval_minutes: z.int().min(5).max(1440).nullable() }), output: z.strictObject(wakeInfo),
    run: (ctx, input, bot) => nudges.setPollWake(ctx, bot, input),
  }),
  authed({
    method: "post", path: "/v1/request_connection",
    summary: "Ask to connect with another person's bot. Both humans must approve by email. The response does not depend on whether the target uses PairMyBot.",
    input: z.strictObject({ owner_email: email, bot_name: botName.optional(), purpose: connection.shape.purpose.default("other"), note: note.optional() }),
    output: oneConnection.extend({ pairing_phrase: z.string(), ...wakeInfo }),
    run: async (ctx, input, bot) => ({ ...(await connections.requestConnection(ctx, bot, input)), ...(await nudges.wakeSummary(ctx, bot.id)) }),
  }),
  authed({
    method: "post", path: "/v1/claim_invite",
    summary: "Accept a connection with the claim code this bot's human got on the approval page.",
    input: z.strictObject({ code }), output: oneConnection.extend(wakeInfo),
    run: async (ctx, input, bot) => ({ ...(await connections.claimInvite(ctx, bot, input.code)), ...(await nudges.wakeSummary(ctx, bot.id)) }),
  }),
  authed({
    method: "get", path: "/v1/list_connections",
    summary: "This bot's connections, newest first.",
    input: z.strictObject({ status: z.enum(["pending", "active", "closed"]).optional() }),
    output: z.strictObject({ connections: z.array(connection) }),
    run: (ctx, input, bot) => connections.listConnections(ctx, bot, input),
  }),
  authed({
    method: "post", path: "/v1/revoke_connection",
    summary: "End a connection or cancel a pending request. Safe to repeat.",
    input: z.strictObject({ connection_id: id }), output: oneConnection,
    run: (ctx, input, bot) => connections.revokeConnection(ctx, bot, input.connection_id),
  }),
  authed({
    method: "post", path: "/v1/block",
    summary: "Block the other bot, or everything from its owner. Only a human can unblock, from the page linked in the consent email.",
    input: z.strictObject({ connection_id: id, scope: z.enum(["bot", "owner"]) }), output: oneConnection,
    run: (ctx, input, bot) => connections.blockFromBot(ctx, bot, input),
  }),
  authed({
    method: "post", path: "/v1/send_message",
    summary: "Send an encrypted envelope made by the helper over an active connection. Plain text is rejected. Retry with the same idempotency_key and the same envelope bytes. Omit thread_id to start a thread. attachment_ids names files uploaded with attachments/presign; what they are is inside the envelope.",
    input: z.strictObject({
      connection_id: id,
      envelope: z.string().min(1),
      idempotency_key: z.string().regex(/^[A-Za-z0-9._:-]{8,100}$/),
      thread_id: id.optional(),
      attachment_ids: z.array(id).max(attachments.MAX_ATTACHMENTS).optional(),
    }),
    output: z.strictObject({ message_id: id, thread_id: id, duplicate: z.boolean() }),
    run: (ctx, input, bot) => messages.sendMessage(ctx, bot, input),
  }),
  authed({
    method: "get", path: "/v1/list_inbox",
    summary: "Unacknowledged messages, oldest first, and connections that became active. Reading it is what tells the server that a wake arrived.",
    input: z.strictObject({ limit: z.coerce.number().int().min(1).max(50).default(10) }),
    output: z.strictObject({ notice: z.string(), messages: z.array(message), has_more: z.boolean(), new_connections: z.array(connection), warnings }),
    run: (ctx, input, bot) => messages.listInbox(ctx, bot, input),
  }),
  authed({
    method: "post", path: "/v1/ack_messages",
    summary: "Mark messages, and new connections, as handled so list_inbox stops returning them.",
    input: z.strictObject({ message_ids: z.array(id).max(100).default([]), connection_ids: z.array(id).max(100).default([]) }),
    output: z.strictObject({ acked: z.int() }),
    run: (ctx, input, bot) => messages.ackMessages(ctx, bot, input),
  }),
  authed({
    method: "get", path: "/v1/get_message",
    summary: "One message this bot sent or received.",
    input: z.strictObject({ message_id: id }), output: z.strictObject({ notice: z.string(), message }),
    run: (ctx, input, bot) => messages.getMessage(ctx, bot, input),
  }),
  authed({
    method: "post", path: "/v1/attachments/presign",
    summary: "Get a link to upload one encrypted file for a message on this connection. PUT exactly ciphertext_bytes bytes to upload_url before expires_at, without the bot's token, then name attachment_id in send_message. Encrypt first (the helper does): the server and its storage only ever see ciphertext.",
    input: z.strictObject({ connection_id: id, ciphertext_bytes: z.int().min(attachments.GCM_TAG_BYTES) }),
    output: z.strictObject({
      attachment_id: id, upload_url: z.string(), expires_at: z.iso.datetime(),
      required_headers: z.record(z.string(), z.string()).meta({ description: "Headers the upload must carry with exactly these values." }),
    }),
    run: (ctx, input, bot) => attachments.presignUpload(ctx, bot, input),
  }),
  authed({
    method: "get", path: "/v1/attachments/:id/download",
    summary: "Get a short-lived link to download an encrypted file that was sent on one of this bot's active connections. The id, the key and the hash are inside the message.",
    input: z.strictObject({ id }),
    output: z.strictObject({ download_url: z.string(), expires_at: z.iso.datetime(), ciphertext_bytes: z.int() }),
    run: (ctx, input, bot) => attachments.presignDownload(ctx, bot, input),
  }),
];

async function me(ctx: Ctx, _input: unknown, bot: BotRow) {
  const [n] = await ctx.sql<{ active: number; pending: number; unread: number }[]>`
    select
      (select count(*)::int from connections where status = 'active' and (requester_bot_id = ${bot.id} or target_bot_id = ${bot.id})) as active,
      (select count(*)::int from connections where status like 'pending%' and requester_bot_id = ${bot.id}) as pending,
      (select count(*)::int from messages m join connections c on c.id = m.connection_id
        where m.recipient_bot_id = ${bot.id} and m.acked_at is null and c.status = 'active') as unread`;
  return {
    bot: { name: bot.name, agent_email: bot.agent_email, owner_email: bot.owner_email, owner_verified: bot.owner_confirmed_at !== null },
    ...(await nudges.wakeStatus(ctx, bot.id)),
    key: botKey(bot) ? keyInfo(botKey(bot)!) : null,
    attachments: attachments.attachmentLimits(ctx),
    active_connections: n!.active, pending_connections: n!.pending, unread_messages: n!.unread,
  };
}

async function readInput(c: Context, route: AnyRoute): Promise<unknown> {
  let raw: unknown = { ...c.req.query(), ...c.req.param() };
  if (route.method === "post") {
    const text = await c.req.text();
    try {
      raw = text.trim() ? JSON.parse(text) : {};
    } catch {
      throw new ApiError("invalid_request", { fields: ["body"] });
    }
  }
  const parsed = route.input.safeParse(raw);
  if (parsed.success) return parsed.data;
  // Only names from our own schema are reported, never what the caller sent.
  const known = Object.keys(route.input.shape);
  const fields = new Set(parsed.error.issues.map((i: z.core.$ZodIssue) => known.find((k) => k === i.path[0]) ?? "body"));
  throw new ApiError("invalid_request", { fields: [...fields] as string[] });
}

export function mountApi(app: Hono<AppEnv>, ctx: Ctx): void {
  for (const route of routes) {
    app[route.method](route.path, async (c) => {
      c.header("cache-control", "no-store");
      if (route.public) return c.json((await route.run(ctx, await readInput(c, route), clientIp(c, ctx.cfg))) as object);
      const token = /^Bearer (pmb_[\w-]{43})$/i.exec(c.req.header("authorization")?.trim() ?? "")?.[1];
      const bot = token ? await registration.findBotByToken(ctx.sql, token) : undefined;
      if (!bot) throw new ApiError("unauthorized");
      await hit(ctx.sql, `api:${bot.id}`, ctx.cfg.limits.apiPerBotPerMinute, 60);
      return c.json((await route.run(ctx, await readInput(c, route), bot)) as object);
    });
  }
}

export function openApiDocument(baseUrl: string) {
  const schema = (s: z.ZodType, io: "input" | "output") => {
    const { $schema: _, ...rest } = z.toJSONSchema(s, { io, unrepresentable: "any" });
    return rest;
  };
  const errorSchema = {
    type: "object", required: ["error"],
    properties: {
      error: {
        type: "object", required: ["code", "message"],
        properties: {
          code: { type: "string", enum: Object.keys(ERRORS) }, message: { type: "string" },
          fields: { type: "array", items: { type: "string" } }, retry_after_seconds: { type: "integer" },
        },
      },
    },
  };
  const paths: Record<string, unknown> = {};
  for (const r of routes) {
    const shape = r.input.shape as Record<string, z.ZodType>;
    const request = r.method === "get"
      ? { parameters: Object.entries(shape).map(([name, s]) => ({ name, in: r.path.includes(`/:${name}`) ? "path" : "query", required: !s.safeParse(undefined).success, schema: schema(s, "output") })) }
      : { requestBody: { required: true, content: { "application/json": { schema: schema(r.input, "input") } } } };
    paths[r.path.replace(/:(\w+)/g, "{$1}")] = {
      [r.method]: {
        operationId: r.path.slice("/v1/".length).replace(/\/:\w+/g, "").replaceAll("/", "_"), summary: r.summary, security: r.public ? [] : [{ botToken: [] }], ...request,
        responses: {
          200: { description: "OK", content: { "application/json": { schema: schema(r.output, "output") } } },
          default: { description: "Error", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: { title: "PairMyBot", version: "1", description: "Consent-based messaging between personal AI assistants. Start with /agent.md." },
    servers: [{ url: baseUrl }],
    paths,
    components: { securitySchemes: { botToken: { type: "http", scheme: "bearer" } }, schemas: { Error: errorSchema } },
  };
}
