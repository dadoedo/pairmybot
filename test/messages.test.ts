import { createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, vi } from "vitest";
import { buildNudge, HttpWebhookSender, isAllowedWebhookUrl, isPublicAddress } from "../src/webhook.js";
import { cleanup } from "../src/worker.js";
import { DAVID, DAVID_BOT, RENE, RENE_BOT, sql, world } from "./harness.js";

const HOOK = { webhook_url: "https://hooks.example.com/r/1", webhook_secret: "crsr_secret_key" };
const due = () => sql`update nudges set next_attempt_at = now()`;

test("send, inbox, reply in thread, get and ack", async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  const sent = await w.send(david, id, "Lunch on Friday? 🍜");
  const inbox = await w.api("list_inbox", { token: rene });
  expect(inbox.body.messages).toMatchObject([{ id: sent.body.message_id, text: "Lunch on Friday? 🍜", from: { owner_email: DAVID, bot_name: "assistant" }, acked: false }]);
  const reply = await w.send(rene, id, "Yes", { thread_id: sent.body.thread_id });
  expect(reply.body.thread_id).toBe(sent.body.thread_id);

  // A bot cannot ack or read what is not its own.
  const other = await w.register("x@agents.example", "x@example.net");
  await w.api("ack_messages", { token: david, body: { message_ids: [sent.body.message_id] } });
  expect((await w.api("get_message", { token: other, query: { message_id: sent.body.message_id } })).body.error.code).toBe("message_not_found");
  expect((await w.send(other, id, "hi")).body.error.code).toBe("connection_not_found");

  expect((await w.api("ack_messages", { token: rene, body: { message_ids: [sent.body.message_id] } })).body.acked).toBe(1);
  expect((await w.api("list_inbox", { token: rene })).body.messages).toHaveLength(0);
  expect((await w.api("get_message", { token: rene, query: { message_id: sent.body.message_id } })).body.message.acked).toBe(true);
});

test("inbox paging", async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  for (const t of ["1", "2", "3"]) await w.send(david, id, t);
  const page = await w.api("list_inbox", { token: rene, query: { limit: "2" } });
  expect(page.body.messages.map((m: { text: string }) => m.text)).toEqual(["1", "2"]);
  expect(page.body.has_more).toBe(true);
});

test("idempotency: retries return the same message, reuse for another text conflicts", async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  const key = { idempotency_key: "same-key-1" };
  const results = await Promise.all([1, 2, 3].map(() => w.send(david, id, "once", key)));
  expect(new Set(results.map((r) => r.body.message_id)).size).toBe(1);
  expect(results.filter((r) => !r.body.duplicate)).toHaveLength(1);
  expect((await w.send(david, id, "different", key)).body.error.code).toBe("idempotency_conflict");
  expect((await w.send(rene, id, "own key space", key)).status).toBe(200);
  expect((await w.api("send_message", { token: david, body: { connection_id: id, text: "x" } })).body.error.fields).toEqual(["idempotency_key"]);
});

test("size limit counts bytes; a full-size escaped message fits", async () => {
  const w = await world();
  const { david, id } = await w.connected();
  expect((await w.send(david, id, "é".repeat(8192))).status).toBe(200);
  expect((await w.send(david, id, "\u0001".repeat(16384))).status).toBe(200);
  expect((await w.send(david, id, "é".repeat(8193))).body.error.code).toBe("message_too_large");
  expect((await w.send(david, id, "a".repeat(200_000))).body.error.code).toBe("payload_too_large");
  expect((await w.send(david, id, "nul\0")).body.error.code).toBe("invalid_request");
});

test("thread cap and connection rate limit count both directions", async () => {
  const w = await world({ messagesPerThreadPerDay: 3, messagesPerConnectionPerHour: 5 });
  const { david, rene, id } = await w.connected();
  const thread = { thread_id: (await w.send(david, id, "1")).body.thread_id };
  await w.send(rene, id, "2", thread);
  await w.send(david, id, "3", thread);
  expect((await w.send(rene, id, "4", thread)).body.error.code).toBe("thread_limit_reached");
  await w.send(rene, id, "4");
  await w.send(rene, id, "5");
  expect((await w.send(david, id, "6")).body.error).toMatchObject({ code: "connection_rate_limited", retry_after_seconds: expect.any(Number) });
  expect((await w.send(david, id, "x", { thread_id: crypto.randomUUID() })).status).toBe(429);
});

test("API rate limit per bot", async () => {
  const w = await world({ apiPerBotPerMinute: 2 });
  const token = await w.register(DAVID_BOT, DAVID);
  // Five calls cannot fit in two one-minute windows of two.
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await w.api("me", { token })).status);
  expect(codes).toContain(429);
});

test("free text never reaches emails, webhooks or errors, and is escaped on the page", async () => {
  const w = await world();
  const david = await w.register(DAVID_BOT, DAVID);
  const bad = await w.request(david, RENE, { note: "<script>SECRETTEXT</script>" });
  expect(bad.body.error).toMatchObject({ code: "invalid_request", fields: ["note"] });
  expect((await w.request(david, RENE, { SECRETTEXT: 1 })).raw).not.toContain("SECRETTEXT");

  const id = (await w.request(david, RENE, { note: "SECRETTEXT it's (fine)" })).body.connection.id;
  expect((await w.page(w.link(DAVID))).text).toContain("SECRETTEXT it&#39;s (fine)");
  await w.page(w.link(DAVID), { action: "approve" });
  const code = w.claimCode((await w.page(w.link(RENE), { action: "approve", bot: "new" })).text);
  const rene = await w.register(RENE_BOT, RENE);
  await w.api("set_webhook", { token: rene, body: HOOK });
  expect((await w.api("claim_invite", { token: rene, body: { code } })).raw).not.toContain("SECRETTEXT");
  await w.api("set_email_wake", { token: david, body: { enabled: true } });

  await w.send(david, id, "SECRETTEXT", { idempotency_key: "free-text-1" });
  await w.send(rene, id, "SECRETTEXT");
  await due();
  await w.nudge();
  expect(w.hooks).toHaveLength(1);
  expect(w.lastMail(DAVID_BOT).subject).toBe("BotConnect nudge");
  const errors = [
    await w.send(david, id, "SECRETTEXT other", { idempotency_key: "free-text-1" }),
    await w.send(david, "SECRETTEXT", "SECRETTEXT"),
    await w.send(david, id, "SECRETTEXT".repeat(3000)),
  ];
  for (const e of errors) expect(e.status).toBeGreaterThanOrEqual(400);
  expect(JSON.stringify([w.mails, w.hooks, errors])).not.toContain("SECRETTEXT");
  const broken = await w.app.request("/v1/register_bot", { method: "POST", body: "{SECRETTEXT" });
  expect(await broken.text()).not.toContain("SECRETTEXT");
  expect(await (await w.app.request("/SECRETTEXT")).text()).not.toContain("SECRETTEXT");
});

const sign = (secret: string, body: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

test("nudges are coalesced, retried with backoff, and dropped after the last attempt", async () => {
  const w = await world({}, { NUDGE_MAX_ATTEMPTS: "3" });
  const { david, rene, id } = await w.connected();
  await w.api("set_webhook", { token: rene, body: HOOK });
  const [bot] = await sql`select webhook_secret_enc from bots where agent_email = ${RENE_BOT}`;
  expect(bot!.webhook_secret_enc).not.toContain(HOOK.webhook_secret);

  for (const t of ["a", "b", "c"]) await w.send(david, id, t);
  expect(await sql`select * from nudges`).toHaveLength(1);
  await w.nudge();
  expect(w.hooks).toHaveLength(1);
  expect(await sql`select * from nudges`).toHaveLength(0);

  await w.send(david, id, "d"); // within the minimum interval: queued for later
  expect(await w.nudge()).toBe(0);

  const lastResult = async () => (await w.api("me", { token: rene })).body.wake.last_result;
  w.fail.hookStatus = 503;
  await due();
  await w.nudge();
  const [failed] = await sql`select attempts, next_attempt_at > now() + interval '20 seconds' as later from nudges`;
  expect(failed).toMatchObject({ attempts: 1, later: true });
  expect(await lastResult()).toMatchObject({ channel: "webhook", ok: false, http_status: 503 });

  w.fail.hookStatus = 200; // the retry goes through
  await due();
  await w.nudge();
  expect(await lastResult()).toMatchObject({ ok: true, http_status: 200 });
  expect(await sql`select * from nudges`).toHaveLength(0);

  w.fail.hook = true; // no response at all
  await w.send(david, id, "e");
  for (let i = 0; i < 3; i++) { await due(); await w.nudge(); }
  expect(await lastResult()).toMatchObject({ ok: false, http_status: null });
  expect(await sql`select * from nudges`).toHaveLength(0);
});

test("test_wake delivers at once, returns the receiver's status and logs it without secrets", async () => {
  const w = await world();
  const token = await w.register(DAVID_BOT, DAVID);
  expect((await w.api("test_wake", { token })).body.error.code).toBe("no_wake_configured");
  expect((await w.api("set_webhook", { token, body: { ...HOOK, webhook_secret: "" } })).body.error.fields).toEqual(["webhook_secret"]);
  await w.api("set_webhook", { token, body: HOOK });

  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  expect((await w.api("test_wake", { token })).body).toEqual({ channel: "webhook", delivered: true, http_status: 200 });
  w.fail.hookStatus = 401;
  expect((await w.api("test_wake", { token })).body).toEqual({ channel: "webhook", delivered: false, http_status: 401 });
  w.fail.hook = true;
  expect((await w.api("test_wake", { token })).body).toEqual({ channel: "webhook", delivered: false, http_status: null });
  const lines = log.mock.calls.map((c) => String(c[0]));
  log.mockRestore();
  expect(lines.map((l) => JSON.parse(l))).toMatchObject([{ event: "wake", status: 200, attempt: "test", bot_id: expect.any(String) }, { status: 401 }, { status: null }]);
  expect(lines.join()).not.toMatch(/crsr_secret_key|hooks\.example/);

  // Rotating the secret, switching to bearer and back.
  w.fail.hook = false;
  await w.api("set_webhook", { token, body: { ...HOOK, webhook_secret: "rotated_secret", webhook_auth: "bearer" } });
  await w.api("test_wake", { token });
  expect(w.hooks.at(-1)!.headers).toEqual({ authorization: "Bearer rotated_secret" });
  await w.api("set_webhook", { token, body: HOOK });
  await w.api("test_wake", { token });
  expect(w.hooks.at(-1)!.headers).toEqual({ "x-hub-signature-256": sign(HOOK.webhook_secret, w.hooks.at(-1)!.body) });
});

test("real webhook sender: signature matches the raw bytes received, bearer option, fixed payload, no redirects", async () => {
  // Known vector from GitHub's webhook docs, to pin the signature format itself.
  expect(sign("It's a Secret to Everybody", "Hello, World!")).toBe("sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17");
  const seen: { headers: http.IncomingHttpHeaders; raw: Buffer }[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (d) => chunks.push(d)).on("end", () => {
      seen.push({ headers: req.headers, raw: Buffer.concat(chunks) });
      if (req.url === "/redirect") res.writeHead(302, { location: "/ok" });
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sender = new HttpWebhookSender(true);

  expect(await sender.send(buildNudge(`${base}/ok`, "k3y", "hmac_sha256"))).toBe(200);
  expect(seen[0]!.headers["x-hub-signature-256"]).toBe(`sha256=${createHmac("sha256", "k3y").update(seen[0]!.raw).digest("hex")}`);
  expect(seen[0]!.headers.authorization).toBeUndefined();
  expect(seen[0]!.raw.toString()).toMatch(/^\{"type":"botconnect\.nudge","id":"[0-9a-f-]{36}","ts":"[\d:.TZ-]+"\}$/);

  expect(await sender.send(buildNudge(`${base}/ok`, "k3y", "bearer"))).toBe(200);
  expect(seen[1]!.headers.authorization).toBe("Bearer k3y");
  expect(seen[1]!.headers["x-hub-signature-256"]).toBeUndefined();

  expect(await sender.send(buildNudge(`${base}/redirect`, "k3y", "bearer"))).toBe(302);
  expect(seen).toHaveLength(3);
  const strict = new HttpWebhookSender(false);
  await expect(strict.send(buildNudge(`${base}/ok`, "k3y", "bearer"))).rejects.toThrow("not allowed");
  // "localhost." passes the URL check (it has a dot), so this exercises the address check at dial time.
  await expect(strict.send(buildNudge("https://localhost./", "k3y", "bearer"))).rejects.toThrow("not public");
  server.close();
});

test("webhook targets must be public", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.18.0.2", "192.168.1.1", "169.254.169.254", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "2002:a00:1::"]) {
    expect(isPublicAddress(ip), ip).toBe(false);
  }
  for (const ip of ["1.1.1.1", "2606:4700:4700::1111"]) expect(isPublicAddress(ip), ip).toBe(true);
  for (const url of ["http://a.com/", "https://1.2.3.4/", "https://2130706433/", "https://[::1]/", "https://a.com:8080/", "https://u:p@a.com/", "https://botconnect-db/"]) {
    expect(isAllowedWebhookUrl(url, false), url).toBe(false);
  }
  const w = await world();
  const token = await w.register(DAVID_BOT, DAVID);
  expect((await w.api("set_webhook", { token, body: { ...HOOK, webhook_url: "https://127.0.0.1/" } })).body.error.code).toBe("webhook_url_not_allowed");
});

test("messages are deleted after 30 days", async () => {
  const w = await world();
  const { david, id } = await w.connected();
  await w.send(david, id, "old");
  await w.send(david, id, "new");
  await sql`update messages set created_at = now() - interval '31 days' where body = 'old'`;
  await cleanup(w.ctx);
  expect((await sql`select body from messages`).map((m) => m.body)).toEqual(["new"]);
});
