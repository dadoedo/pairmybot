import { afterAll, beforeEach, expect } from "vitest";
import * as helper from "../docs-site/agent/v4/pairmybot.mjs";
import { routes } from "../src/api.js";
import { createApp } from "../src/app.js";
import { loadConfig, type Limits } from "../src/config.js";
import { Ctx } from "../src/context.js";
import { connect } from "../src/db.js";
import type { Mail } from "../src/mailer.js";
import { processNudges } from "../src/nudges.js";
import type { WebhookRequest } from "../src/webhook.js";
import { TEST_DATABASE_URL } from "./env.js";

export const BASE = "https://pairmybot.com";
export const sql = connect(TEST_DATABASE_URL);
afterAll(() => sql.end());
export type Identity = ReturnType<typeof helper.generateIdentity>;
// Hybrid identities (X25519 + ML-KEM-768) of test bots, by agent email, so re-registering a bot keeps its keys.
const botKeys = new Map<string, Identity>();
const tokenAgent = new Map<string, string>();
export const keyOf = (token: string): Identity | undefined => botKeys.get(tokenAgent.get(token) ?? "");
/** Raw peer keys from a key view ({ x25519, mlkem768, fingerprint }) of the API. */
export const rawKeys = (k: { x25519: string; mlkem768: string }) => helper.peerKeys(k);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

beforeEach(async () => {
  botKeys.clear();
  tokenAgent.clear();
  await sql`truncate accounts, bots, registrations, connections, blocks, email_links, suppressions, messages, attachments, nudges, rate_counters cascade`;
});

export interface Res { status: number; body: any; raw: string }

export async function world(limits: Partial<Limits> = {}, env: Record<string, string> = {}) {
  const cfg = loadConfig({
    PUBLIC_BASE_URL: BASE, DATABASE_URL: TEST_DATABASE_URL, MAIL_FROM: "PairMyBot <bot@pairmybot.com>",
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"), ...env,
  });
  Object.assign(cfg.limits, { registerPerIpPerHour: 1000, verifyPerIpPerHour: 1000 }, limits);
  const mails: Mail[] = [];
  const hooks: WebhookRequest[] = [];
  const fail = { mail: false, hook: false, hookStatus: 200 };
  const ctx = new Ctx(
    cfg, sql,
    { send: async (m) => { if (fail.mail) throw new Error("mail down"); mails.push(m); } },
    { send: async (req) => { if (fail.hook) throw new Error("hook down"); hooks.push(req); return fail.hookStatus; } },
  );
  const app = await createApp(ctx);

  /** Calls the API. Every 200 is checked against the response schema that /openapi.json is generated from. */
  async function api(op: string, opts: { token?: string; body?: unknown; query?: Record<string, string> } = {}): Promise<Res> {
    const route = routes.find((r) => new RegExp(`^${r.path.replace(/:\w+/g, "[^/]+")}$`).test(`/v1/${op}`));
    if (!route) throw new Error(`no route ${op}`);
    const qs = opts.query ? `?${new URLSearchParams(opts.query)}` : "";
    const res = await app.request(`/v1/${op}${qs}`, {
      method: route.method.toUpperCase(),
      headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
      body: route.method === "post" ? JSON.stringify(opts.body ?? {}) : undefined,
    });
    await ctx.flush();
    const raw = await res.text();
    const body = JSON.parse(raw);
    if (res.status === 200) route.output.parse(body);
    else expect(body.error).toMatchObject({ code: expect.any(String), message: expect.any(String) });
    return { status: res.status, body, raw };
  }

  async function page(path: string, form?: Record<string, string>) {
    const res = await app.request(path, form ? { method: "POST", body: new URLSearchParams(form) } : {});
    await ctx.flush();
    return { status: res.status, text: await res.text() };
  }

  const lastMail = (to: string, subject = ""): Mail => {
    const m = mails.findLast((x) => x.to === to && x.subject.includes(subject));
    if (!m) throw new Error(`no mail to ${to}`);
    return m;
  };
  const mailsTo = (to: string) => mails.filter((m) => m.to === to);
  const link = (to: string, kind: "c" | "u" = "c") => new RegExp(`${BASE}(/${kind}/[\\w-]+)`).exec(lastMail(to).text)![1]!;

  async function startRegistration(agent: string, owner: string, name = "assistant") {
    const reg = await api("register_bot", { body: { agent_email: agent, bot_name: name, owner_email: owner } });
    expect(reg.status).toBe(200);
    const code = /code: ([A-Z0-9-]+)/.exec(lastMail(agent, "registration code").text)![1]!;
    return { registration_id: reg.body.registration_id as string, code };
  }
  /** Registers a bot and, unless `key` is false, uploads its two public keys as the helper's init would. */
  async function register(agent: string, owner: string, name = "assistant", opts: { key?: boolean } = {}): Promise<string> {
    const res = await api("verify_bot", { body: await startRegistration(agent, owner, name) });
    expect(res.status).toBe(200);
    const token = res.body.token as string;
    tokenAgent.set(token, agent);
    if (opts.key !== false) await setKey(token);
    return token;
  }
  async function setKey(token: string) {
    const agent = tokenAgent.get(token)!;
    if (!botKeys.has(agent)) botKeys.set(agent, helper.generateIdentity());
    const res = await api("set_key", { token, body: helper.publicKeys(botKeys.get(agent)!) });
    expect(res.status).toBe(200);
    return res;
  }
  const request = (token: string, owner_email: string, extra: object = {}) =>
    api("request_connection", { token, body: { owner_email, ...extra } });
  const claimCode = (html: string) => /claim code ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(html)![1]!;

  /** David (with a bot) and René (without one) go through the whole flow. */
  async function connected() {
    const david = await register(DAVID_BOT, DAVID);
    const id = (await request(david, RENE)).body.connection.id as string;
    await page(link(DAVID), { action: "approve" });
    const approved = await page(link(RENE), { action: "approve", bot: "new" });
    const rene = await register(RENE_BOT, RENE, "helper");
    const claim = await api("claim_invite", { token: rene, body: { code: claimCode(approved.text) } });
    expect(claim.body.connection).toMatchObject({ id, status: "active" });
    return { david, rene, id };
  }
  let n = 0;
  /**
   * Encrypts like the helper does, with the connection's frozen keys. Where no real envelope can be
   * made (no keys yet, a malformed id, text over the limit), it uses random peer keys or the raw text,
   * so the server's own checks are what the test sees.
   */
  async function envelope(token: string, connection_id: string, text: string, extra: { idempotency_key?: string; thread_id?: string } = {}) {
    const key = extra.idempotency_key ?? `test-key-${++n}`;
    const identity = keyOf(token);
    if (!identity || !UUID.test(connection_id)) return { key, envelope: text };
    const conn = (await api("list_connections", { token })).body.connections?.find((c: { id: string }) => c.id === connection_id);
    const peer = conn?.keys ? rawKeys(conn.keys.peer) : helper.generateIdentity();
    try {
      return { key, envelope: helper.seal({ identity, peer, conn: connection_id, key, thread: extra.thread_id ?? "new", text }) };
    } catch {
      return { key, envelope: text };
    }
  }
  const sendEnvelope = (token: string, connection_id: string, env: string, key: string, extra: { thread_id?: string } = {}) =>
    api("send_message", { token, body: { connection_id, envelope: env, idempotency_key: key, ...extra } });
  async function send(token: string, connection_id: string, text: string, extra: { idempotency_key?: string; thread_id?: string } = {}) {
    const e = await envelope(token, connection_id, text, extra);
    return sendEnvelope(token, connection_id, e.envelope, e.key, extra.thread_id ? { thread_id: extra.thread_id } : {});
  }
  /** Decrypts a message from list_inbox or get_message for the bot with this token. */
  async function decrypt(token: string, m: { connection_id: string; thread_id: string; envelope: string }): Promise<string> {
    const conn = (await api("list_connections", { token })).body.connections.find((c: { id: string }) => c.id === m.connection_id);
    return helper.open(m.envelope, {
      identity: keyOf(token)!, peer: rawKeys(conn.keys.peer),
      conn: m.connection_id, thread: m.thread_id, newThreadOk: true,
    }).text;
  }
  const status = async (token: string, id: string) =>
    (await api("list_connections", { token })).body.connections.find((c: { id: string }) => c.id === id)?.status;
  const nudge = () => processNudges(ctx);

  return {
    ctx, cfg, app, api, page, mails, hooks, fail, lastMail, mailsTo, link, startRegistration, register, setKey, request, claimCode,
    connected, envelope, sendEnvelope, send, decrypt, status, nudge,
  };
}

export const DAVID = "david@example.com";
export const RENE = "rene@example.org";
export const DAVID_BOT = "david@agents.example";
export const RENE_BOT = "rene@agents.example";
