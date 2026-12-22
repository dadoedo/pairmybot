import { createHmac } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, vi } from "vitest";
import { enqueueNudge, OWNER_ALERT_MAX_AGE_SECONDS, processReminders, REMINDER_DELAYS_SECONDS } from "../src/nudges.js";
import { Ctx } from "../src/context.js";
import { buildNudge, HttpWebhookSender, SIGNATURE_HEADER } from "../src/webhook.js";
import { DAVID, DAVID_BOT, RENE, RENE_BOT, sql, world } from "./harness.js";

const URL_ = "https://hooks.example.com/r/1";
const HOOK = { webhook_url: URL_, webhook_secret: "crsr_secret_key" };
const SECRET = "5f".repeat(32); // what the helper writes: 64 hex digits
const TIMESTAMPED = { webhook_url: URL_, webhook_secret: SECRET, webhook_auth: "timestamped_hmac_sha256" };
const due = () => sql`update nudges set next_attempt_at = now()`;
/** Pretends that whatever is waiting for this bot arrived so many minutes ago, and that a wake that got through for it did then too. */
const waitingFor = (agent: string, minutes: number) =>
  sql`update bots set wake_pending_since = now() - make_interval(mins => ${minutes}),
    wake_nudged_at = case when wake_nudged_at is not null then now() - make_interval(mins => ${minutes}) end
    where agent_email = ${agent}`;
const bot = async (agent: string) => (await sql`select * from bots where agent_email = ${agent}`)[0]!;
const nudgeMails = (w: { mails: { to: string; subject: string }[] }, to: string) => w.mails.filter((m) => m.to === to && m.subject === "PairMyBot nudge");
const alerts = (w: { mails: { to: string; subject: string }[] }, to: string) => w.mails.filter((m) => m.to === to && m.subject.includes("has something waiting"));
const signed = (secret: string, t: string, body: string) => createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");

// ---------------------------------------------------------------- the timestamped signature

test("timestamped_hmac_sha256: t=<unix seconds>,v1=<HMAC of t.body> over the raw bytes, with a fresh t on every attempt", { timeout: 60_000 }, async () => {
  // A fixed vector, computed independently: HMAC-SHA256(key "whsec_test_secret_0123456789abcdef", "1700000000." + body).
  const at = new Date(1_700_000_000_000);
  const fixed = buildNudge(URL_, "whsec_test_secret_0123456789abcdef", "timestamped_hmac_sha256", at);
  expect(Object.keys(fixed.headers)).toEqual(["X-PairMyBot-Signature"]);
  expect(SIGNATURE_HEADER).toBe("X-PairMyBot-Signature");
  const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(fixed.headers[SIGNATURE_HEADER]!)!;
  expect(t).toBe("1700000000");
  expect(v1).toBe(createHmac("sha256", "whsec_test_secret_0123456789abcdef").update(Buffer.concat([Buffer.from("1700000000."), Buffer.from(fixed.body)])).digest("hex"));
  expect(JSON.parse(fixed.body)).toMatchObject({ type: "pairmybot.nudge", ts: "2023-11-14T22:13:20.000Z" });
  // The signature depends on the time: a retry one second later is signed again, not replayed.
  const later = buildNudge(URL_, "whsec_test_secret_0123456789abcdef", "timestamped_hmac_sha256", new Date(1_700_000_001_000));
  expect(later.headers[SIGNATURE_HEADER]).toMatch(/^t=1700000001,v1=/);
  expect(later.headers[SIGNATURE_HEADER]!.split("v1=")[1]).not.toBe(v1);

  // The two older schemes are untouched.
  expect(buildNudge(URL_, "k3y", "bearer").headers).toEqual({ authorization: "Bearer k3y" });
  const gh = buildNudge(URL_, "k3y", "hmac_sha256");
  expect(gh.headers).toEqual({ "x-hub-signature-256": `sha256=${createHmac("sha256", "k3y").update(gh.body).digest("hex")}` });

  // Over real HTTP: what the receiver verifies is exactly the bytes it received.
  const seen: { headers: http.IncomingHttpHeaders; raw: Buffer }[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => { seen.push({ headers: req.headers, raw: Buffer.concat(chunks) }); res.writeHead(200).end(); });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    expect(await new HttpWebhookSender(true).send(buildNudge(`${base}/ok`, SECRET, "timestamped_hmac_sha256"))).toBe(200);
    const [, ts, sig] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(seen[0]!.headers["x-pairmybot-signature"]))!;
    expect(sig).toBe(createHmac("sha256", SECRET).update(`${ts}.`).update(seen[0]!.raw).digest("hex"));
    expect(Math.abs(Date.now() / 1000 - Number(ts))).toBeLessThan(5);
    expect(seen[0]!.headers.authorization).toBeUndefined();
    expect(seen[0]!.headers["x-hub-signature-256"]).toBeUndefined();
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("set_webhook stores the scheme; nudges, retries and tests are each signed with their own timestamp", { timeout: 60_000 }, async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  // A helper-made secret is long; a short one with this scheme is a mistake and is refused, without being echoed.
  const short = await w.api("set_webhook", { token: rene, body: { ...TIMESTAMPED, webhook_secret: "tooshort12" } });
  expect(short.body.error).toMatchObject({ code: "invalid_request", fields: ["webhook_secret"] });
  expect(short.raw).not.toContain("tooshort12");
  expect((await w.api("set_webhook", { token: rene, body: { ...TIMESTAMPED, webhook_auth: "md5" } })).body.error.fields).toEqual(["webhook_auth"]);

  expect((await w.api("set_webhook", { token: rene, body: TIMESTAMPED })).body).toEqual({ wake: { webhook: true, email: false, poll: false }, warnings: [] });
  const row = await bot(RENE_BOT);
  expect(row.webhook_auth).toBe("timestamped_hmac_sha256");
  expect(row.webhook_secret_enc).not.toContain(SECRET);

  const check = (req: { headers: Record<string, string>; body: string }) => {
    expect(Object.keys(req.headers)).toEqual([SIGNATURE_HEADER]);
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(req.headers[SIGNATURE_HEADER]!)!;
    expect(v1).toBe(signed(SECRET, t!, req.body));
    return Number(t);
  };
  expect((await w.api("test_wake", { token: rene })).body).toEqual({ channel: "webhook", delivered: true, http_status: 200 });
  check(w.hooks[0]!);

  // A failed attempt and its retry: two requests, each with its own id and a signature over its own body.
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    w.fail.hookStatus = 500;
    await w.send(david, id, "hello");
    await due();
    await w.nudge();
    vi.setSystemTime(Date.now() + 61_000);
    w.fail.hookStatus = 200;
    await due();
    await w.nudge();
  } finally {
    vi.useRealTimers();
  }
  expect(w.hooks).toHaveLength(3);
  expect(check(w.hooks[2]!) - check(w.hooks[1]!)).toBeGreaterThanOrEqual(60);
  expect(JSON.parse(w.hooks[2]!.body).id).not.toBe(JSON.parse(w.hooks[1]!.body).id);

  // Switching back to the default scheme is still possible, and still exactly what it was.
  await w.api("set_webhook", { token: rene, body: HOOK });
  await w.api("test_wake", { token: rene });
  expect(w.hooks.at(-1)!.headers).toEqual({ "x-hub-signature-256": `sha256=${createHmac("sha256", HOOK.webhook_secret).update(w.hooks.at(-1)!.body).digest("hex")}` });
});

// ---------------------------------------------------------------- warnings

test("a bot that cannot be woken is told so when it connects, and the warning goes away once a wake method works", { timeout: 60_000 }, async () => {
  const w = await world();
  const david = await w.register(DAVID_BOT, DAVID);
  const deaf = { wake: { webhook: false, email: false, poll: false }, warnings: ["no_wake_configured"] };
  const req = await w.request(david, RENE);
  expect(req.body).toMatchObject(deaf);
  expect(req.body.pairing_phrase).toEqual(expect.any(String));
  expect((await w.api("me", { token: david })).body).toMatchObject({ wake: { ...deaf.wake, last_result: null, last_inbox_at: null }, warnings: deaf.warnings });
  expect((await w.api("list_inbox", { token: david })).body.warnings).toEqual(["no_wake_configured"]);
  const noWake = await w.api("test_wake", { token: david });
  expect(noWake.body.error.code).toBe("no_wake_configured");
  expect(noWake.body.error.message).toMatch(/set_webhook, set_email_wake or set_poll_wake/);

  // The other side, accepting with a claim code, hears it in the same answer.
  await w.page(w.link(DAVID), { action: "approve" });
  const approved = await w.page(w.link(RENE), { action: "approve", bot: "new" });
  const rene = await w.register(RENE_BOT, RENE, "helper");
  const claim = await w.api("claim_invite", { token: rene, body: { code: w.claimCode(approved.text) } });
  expect(claim.body).toMatchObject({ connection: { status: "active" }, ...deaf });

  // Each method on its own clears the warning.
  expect((await w.api("set_webhook", { token: rene, body: HOOK })).body).toEqual({ wake: { webhook: true, email: false, poll: false }, warnings: [] });
  expect((await w.api("set_webhook", { token: rene, body: { webhook_url: null } })).body.warnings).toEqual(["no_wake_configured"]);
  expect((await w.api("set_email_wake", { token: rene, body: { enabled: true } })).body).toEqual({ wake: { webhook: false, email: true, poll: false }, warnings: [] });
  expect((await w.api("set_email_wake", { token: rene, body: { enabled: false } })).body.warnings).toEqual(["no_wake_configured"]);
  expect((await w.api("set_poll_wake", { token: rene, body: { interval_minutes: 15 } })).body).toEqual({ wake: { webhook: false, email: false, poll: true }, warnings: [] });
  for (const bad of [4, 1441, 7.5, "15"]) expect((await w.api("set_poll_wake", { token: rene, body: { interval_minutes: bad } })).body.error.fields).toEqual(["interval_minutes"]);
  expect((await w.api("set_poll_wake", { token: rene, body: { interval_minutes: null } })).body.warnings).toEqual(["no_wake_configured"]);
});

test("wake_failing and agent_email_suppressed: a failed wake, and an agent inbox that turned PairMyBot emails off", { timeout: 60_000 }, async () => {
  const w = await world();
  const david = await w.register(DAVID_BOT, DAVID);
  await w.api("set_webhook", { token: david, body: HOOK });
  w.fail.hookStatus = 401;
  expect((await w.api("test_wake", { token: david })).body.delivered).toBe(false);
  expect((await w.api("me", { token: david })).body).toMatchObject({ wake: { last_result: { channel: "webhook", ok: false, http_status: 401 } }, warnings: ["wake_failing"] });
  w.fail.hookStatus = 200;
  await w.api("test_wake", { token: david });
  expect((await w.api("me", { token: david })).body.warnings).toEqual([]);

  // Email wake to a suppressed address would silently do nothing: say so instead.
  await sql`insert into suppressions (email) values (${DAVID_BOT})`;
  expect((await w.api("set_email_wake", { token: david, body: { enabled: true } })).body).toEqual({ wake: { webhook: true, email: true, poll: false }, warnings: ["agent_email_suppressed"] });
  await w.api("set_webhook", { token: david, body: { webhook_url: null } });
  expect((await w.api("me", { token: david })).body.warnings).toEqual(["agent_email_suppressed", "no_wake_configured"]);
  expect((await w.api("test_wake", { token: david })).body.error.code).toBe("no_wake_configured");
  expect(nudgeMails(w, DAVID_BOT)).toHaveLength(0);
});

test("test_wake can test each channel on its own when both are set", { timeout: 60_000 }, async () => {
  const w = await world();
  const david = await w.register(DAVID_BOT, DAVID);
  await w.api("set_webhook", { token: david, body: HOOK });
  expect((await w.api("test_wake", { token: david, body: { channel: "email" } })).body.error.code).toBe("no_wake_configured");
  await w.api("set_email_wake", { token: david, body: { enabled: true } });
  expect((await w.api("test_wake", { token: david })).body).toEqual({ channel: "webhook", delivered: true, http_status: 200 });
  expect(nudgeMails(w, DAVID_BOT)).toHaveLength(0);
  expect((await w.api("test_wake", { token: david, body: { channel: "email" } })).body).toEqual({ channel: "email", delivered: true, http_status: null });
  expect(nudgeMails(w, DAVID_BOT)).toHaveLength(1);
  expect(w.hooks).toHaveLength(1);
  // A failing webhook test reports the webhook; it never quietly sends an email instead.
  w.fail.hookStatus = 500;
  expect((await w.api("test_wake", { token: david, body: { channel: "webhook" } })).body).toEqual({ channel: "webhook", delivered: false, http_status: 500 });
  expect(nudgeMails(w, DAVID_BOT)).toHaveLength(1);
  expect((await w.api("test_wake", { token: david, body: { channel: "sms" } })).body.error.fields).toEqual(["channel"]);
});

// ---------------------------------------------------------------- catch-up

test("catch-up: an approval that arrived while the bot was deaf is delivered as soon as a wake method is set", { timeout: 60_000 }, async () => {
  // The incident: the requester's bot ended setup without a wake method, and the other side approved.
  for (const method of ["webhook", "email", "rotate"] as const) {
    await sql`truncate accounts, bots, registrations, connections, blocks, email_links, suppressions, messages, nudges, rate_counters cascade`;
    const w = await world();
    const { david, rene, id } = await w.connected();
    expect(await sql`select * from nudges`).toHaveLength(0);
    expect((await bot(DAVID_BOT)).wake_pending_since).not.toBeNull();
    expect((await w.api("me", { token: david })).body).toMatchObject({ active_connections: 1, warnings: ["no_wake_configured"] });

    if (method === "email") await w.api("set_email_wake", { token: david, body: { enabled: true } });
    else await w.api("set_webhook", { token: david, body: HOOK });
    if (method === "rotate") {
      // The first webhook is broken; the nudge is backing off when the bot registers a new secret.
      w.fail.hookStatus = 401;
      await w.nudge();
      expect((await sql`select attempts, next_attempt_at > now() as later from nudges`)[0]).toMatchObject({ attempts: 1, later: true });
      w.fail.hookStatus = 200;
      await w.api("set_webhook", { token: david, body: TIMESTAMPED });
    }
    expect(await sql`select attempts, next_attempt_at <= now() as now from nudges`).toEqual([{ attempts: 0, now: true }]);
    expect(await w.nudge()).toBe(1);
    if (method === "email") expect(nudgeMails(w, DAVID_BOT)).toHaveLength(1);
    else expect(Object.keys(w.hooks.at(-1)!.headers)).toEqual([method === "rotate" ? SIGNATURE_HEADER : "x-hub-signature-256"]);
    expect(await sql`select * from nudges`).toHaveLength(0);

    // The woken bot finds the approval in its inbox.
    const inbox = (await w.api("list_inbox", { token: david })).body;
    expect(inbox.new_connections).toMatchObject([{ id, status: "active" }]);
    expect(inbox.warnings).toEqual([]);

    // The same for a message that was waiting: René has no wake method either.
    await w.send(david, id, "are you there?");
    expect(await sql`select * from nudges`).toHaveLength(0);
    await w.api("set_email_wake", { token: rene, body: { enabled: true } });
    await due();
    await w.nudge();
    expect(nudgeMails(w, RENE_BOT)).toHaveLength(1);
  }
});

test("no catch-up nudge when nothing is waiting, when email wake is turned off, or after a test already woke the bot", { timeout: 60_000 }, async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  // René accepted with a claim code and has no messages: nothing to catch up on.
  await w.api("set_webhook", { token: rene, body: HOOK });
  await w.api("set_email_wake", { token: rene, body: { enabled: true } });
  expect(await sql`select * from nudges`).toHaveLength(0);

  // Turning email wake off is not a reason to wake anyone.
  await w.api("set_email_wake", { token: david, body: { enabled: false } });
  expect(await sql`select * from nudges`).toHaveLength(0);

  // David has the approval waiting. Setting the webhook queues the catch-up; the test that follows in
  // every setup wakes him for real, so the queued nudge is dropped instead of waking him twice.
  await w.api("set_webhook", { token: david, body: HOOK });
  expect(await sql`select * from nudges`).toHaveLength(1);
  expect((await w.api("test_wake", { token: david })).body.delivered).toBe(true);
  expect(await sql`select * from nudges`).toHaveLength(0);
  expect(w.hooks).toHaveLength(1);
  // A failed test wakes nobody, so then the catch-up stays.
  await w.send(rene, id, "one more");
  w.fail.hookStatus = 503;
  await w.api("test_wake", { token: david });
  expect(await sql`select * from nudges`).toHaveLength(1);
});

// ---------------------------------------------------------------- webhook -> email fallback

test("a webhook that fails twice in a row falls back to email wake, once per nudge and no faster than the email interval", { timeout: 60_000 }, async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  await w.api("set_webhook", { token: rene, body: HOOK });
  await w.api("set_email_wake", { token: rene, body: { enabled: true } });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  w.fail.hookStatus = 503;

  await w.send(david, id, "one");
  await w.nudge();
  // First failure: plain retry with backoff, no email yet.
  expect(w.hooks).toHaveLength(1);
  expect(nudgeMails(w, RENE_BOT)).toHaveLength(0);
  expect((await sql`select attempts from nudges`)[0]!.attempts).toBe(1);

  await due();
  await w.nudge();
  // Second failure: the same nudge goes out by email, and is done.
  expect(w.hooks).toHaveLength(2);
  expect(nudgeMails(w, RENE_BOT)).toHaveLength(1);
  expect(nudgeMails(w, RENE_BOT)[0]!).toMatchObject({ text: "PairMyBot nudge. This email has no content.\n" });
  expect(await sql`select * from nudges`).toHaveLength(0);
  const me = (await w.api("me", { token: rene })).body;
  expect(me.wake.last_result).toMatchObject({ channel: "email", ok: true, http_status: null });
  // The bot was woken, but its webhook needs repair: the bot is told.
  expect(me.warnings).toEqual(["wake_failing"]);
  expect((await w.api("list_inbox", { token: rene })).body.warnings).toEqual(["wake_failing"]);
  const lines = log.mock.calls.map((c) => JSON.parse(String(c[0]))).filter((l) => l.event === "wake");
  log.mockRestore();
  expect(lines.map((l) => [l.channel, l.ok, l.attempt])).toEqual([["webhook", false, 1], ["webhook", false, 2], ["email", true, 2]]);

  // The next nudge tries the webhook first again (it may have recovered), then needs email. The last
  // nudge email is seconds old, so it waits for the interval instead of sending a second one.
  await w.send(david, id, "two");
  await due();
  await w.nudge();
  expect(w.hooks).toHaveLength(3);
  expect(nudgeMails(w, RENE_BOT)).toHaveLength(1);
  const [waiting] = await sql`select attempts, extract(epoch from next_attempt_at - now())::int as secs, locked_until from nudges`;
  expect(waiting).toMatchObject({ attempts: 0, locked_until: null });
  expect(waiting!.secs).toBeGreaterThan(w.cfg.emailNudgeIntervalSeconds - 30);
  expect(waiting!.secs).toBeLessThanOrEqual(w.cfg.emailNudgeIntervalSeconds);
  await sql`update bots set last_email_nudge_at = now() - interval '10 minutes' where agent_email = ${RENE_BOT}`;
  await due();
  await w.nudge();
  expect(w.hooks).toHaveLength(4); // the webhook is always given its chance first
  expect(nudgeMails(w, RENE_BOT)).toHaveLength(2);
  expect(await sql`select * from nudges`).toHaveLength(0);

  // Once the webhook works again it is used alone, and the warning clears.
  w.fail.hookStatus = 200;
  await w.send(david, id, "three");
  await due();
  await w.nudge();
  expect(w.hooks).toHaveLength(5);
  expect(nudgeMails(w, RENE_BOT)).toHaveLength(2);
  expect((await bot(RENE_BOT)).webhook_failures).toBe(0);
  expect((await w.api("me", { token: rene })).body.warnings).toEqual([]);
});

test("no email fallback without email wake, to a suppressed agent inbox, or before the configured number of failures", { timeout: 60_000 }, async () => {
  const w = await world({}, { WEBHOOK_FAILURES_BEFORE_EMAIL: "3", NUDGE_MAX_ATTEMPTS: "4" });
  const { david, rene, id } = await w.connected();
  await w.api("set_webhook", { token: rene, body: HOOK });
  w.fail.hook = true; // no answer at all
  await w.send(david, id, "one");
  for (let i = 0; i < 4; i++) { await due(); await w.nudge(); }
  expect(nudgeMails(w, RENE_BOT)).toHaveLength(0);
  expect(await sql`select * from nudges`).toHaveLength(0);

  // Email wake on, but the agent inbox unsubscribed: still nothing is sent there.
  await w.api("set_email_wake", { token: rene, body: { enabled: true } });
  await sql`delete from nudges`;
  await sql`insert into suppressions (email) values (${RENE_BOT})`;
  await w.send(david, id, "two");
  for (let i = 0; i < 4; i++) { await due(); await w.nudge(); }
  expect(nudgeMails(w, RENE_BOT)).toHaveLength(0);

  // With the address allowed again, the threshold from the config decides: here the third failure in a row.
  await sql`delete from suppressions`;
  await sql`update bots set webhook_failures = 0 where agent_email = ${RENE_BOT}`;
  await w.send(david, id, "three");
  for (let i = 0; i < 2; i++) { await due(); await w.nudge(); }
  expect(nudgeMails(w, RENE_BOT)).toHaveLength(0);
  await due();
  await w.nudge();
  expect(nudgeMails(w, RENE_BOT)).toHaveLength(1);
});

// ---------------------------------------------------------------- closed loop: reminders

test("reminders at 15 minutes, 1 hour, 6 hours and 24 hours until the bot reads its inbox, the later ones by email", { timeout: 60_000 }, async () => {
  expect(REMINDER_DELAYS_SECONDS).toEqual([900, 3600, 21600, 86400]);
  const w = await world();
  const { david, rene, id } = await w.connected();
  await w.api("set_webhook", { token: rene, body: HOOK });
  await sql`insert into suppressions (email) values (${RENE})`; // keep the owner alert out of this test
  await w.send(david, id, "hello");
  await w.nudge();
  expect(w.hooks).toHaveLength(1); // answered 200, but René's routine never ran

  const remind = async () => { await processReminders(w.ctx); return w.nudge(); };
  expect(await remind()).toBe(0);
  await waitingFor(RENE_BOT, 14);
  expect(await remind()).toBe(0);
  await waitingFor(RENE_BOT, 16);
  expect(await remind()).toBe(1);
  expect(w.hooks).toHaveLength(2);
  expect(await remind()).toBe(0); // one reminder per step, however often the job runs
  expect((await w.api("me", { token: rene })).body.warnings).toEqual([]);

  await waitingFor(RENE_BOT, 61);
  expect(await remind()).toBe(1);
  expect(w.hooks).toHaveLength(3); // no email wake yet, so the webhook again
  expect((await w.api("me", { token: rene })).body.warnings).toEqual(["wake_failing"]); // unanswered for an hour

  // From the third reminder on, a bot with email wake is reminded by email: its webhook says 200 and nothing happens.
  await w.api("set_email_wake", { token: rene, body: { enabled: true } });
  await sql`delete from nudges`;
  await waitingFor(RENE_BOT, 6 * 60 + 1);
  expect(await remind()).toBe(1);
  expect(w.hooks).toHaveLength(3);
  expect(nudgeMails(w, RENE_BOT)).toHaveLength(1);
  await waitingFor(RENE_BOT, 24 * 60 + 1);
  await sql`update bots set last_email_nudge_at = null where agent_email = ${RENE_BOT}`;
  expect(await remind()).toBe(1);
  expect(nudgeMails(w, RENE_BOT)).toHaveLength(2);
  expect((await bot(RENE_BOT)).reminders_sent).toBe(4);
  await waitingFor(RENE_BOT, 72 * 60);
  expect(await remind()).toBe(0); // four reminders, then no more

  // Reading the inbox closes the loop: recorded, reminders reset, and later messages start afresh.
  const before = Date.now();
  expect((await w.api("list_inbox", { token: rene })).body.messages).toHaveLength(1);
  const row = await bot(RENE_BOT);
  expect(row).toMatchObject({ wake_pending_since: null, reminders_sent: 0 });
  expect(row.last_inbox_at.getTime()).toBeGreaterThanOrEqual(before - 2000);
  expect(Date.parse((await w.api("me", { token: rene })).body.wake.last_inbox_at)).toBe(row.last_inbox_at.getTime());
  expect(await remind()).toBe(0);
  await w.send(david, id, "again");
  expect((await bot(RENE_BOT)).wake_pending_since).not.toBeNull();
});

test("reminders stop without an inbox read when nothing is left waiting, and never go to a bot that cannot be pushed", { timeout: 60_000 }, async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  await w.api("set_webhook", { token: rene, body: HOOK });
  await sql`insert into suppressions (email) values (${RENE}), (${DAVID})`;
  await w.send(david, id, "hello");
  await w.nudge();
  // The connection ends before René looks: its messages are no longer shown, so there is nothing to remind about.
  await w.api("revoke_connection", { token: david, body: { connection_id: id } });
  await waitingFor(RENE_BOT, 20);
  await processReminders(w.ctx);
  expect(await w.nudge()).toBe(0);
  expect(await bot(RENE_BOT)).toMatchObject({ wake_pending_since: null, reminders_sent: 0 });

  // A bot with no webhook and no email wake has nothing a reminder could be sent through.
  const w2 = await world();
  await sql`truncate accounts, bots, registrations, connections, blocks, email_links, suppressions, messages, nudges, rate_counters cascade`;
  await w2.connected();
  await sql`insert into suppressions (email) values (${DAVID})`;
  await waitingFor(DAVID_BOT, 120);
  await processReminders(w2.ctx);
  expect(await sql`select * from nudges`).toHaveLength(0);
  expect((await bot(DAVID_BOT)).reminders_sent).toBe(0);
});

// ---------------------------------------------------------------- last resort: the owner

test("owner alert: a deaf bot's owner is emailed once a day, with fixed text, no content, and respecting unsubscribe", { timeout: 60_000 }, async () => {
  const w = await world();
  const { rene, id } = await w.connected(); // David's bot has no wake method; René's approval is waiting for it
  await w.send(rene, id, "SECRET-CANARY-TEXT please call me");
  await processReminders(w.ctx);
  expect(alerts(w, DAVID)).toHaveLength(0); // five minutes of grace: the bot may be mid-setup
  await waitingFor(DAVID_BOT, 6);
  await processReminders(w.ctx);
  expect(alerts(w, DAVID)).toHaveLength(1);
  const mail = alerts(w, DAVID)[0]! as unknown as { subject: string; text: string; headers: Record<string, string> };
  expect(mail.subject).toBe("PairMyBot: your assistant assistant has something waiting");
  const unsub = /https:\/\/pairmybot\.com\/u\/[\w-]+/.exec(mail.text)![0];
  expect(mail.text).toBe(`Something is waiting on PairMyBot for your assistant, but we could not wake it.

Assistant: assistant (${DAVID_BOT})

Ask your assistant: "Any PairMyBot messages?"
If this keeps happening, ask it: "Is PairMyBot working?"

This email has no message content. We send it at most once a day.

--
Don't want emails from PairMyBot? Stop them here:
${unsub}
`);
  expect(mail.headers["List-Unsubscribe"]).toBe(`<${unsub}>`);
  // Nothing about who wrote or what: not the text, not the other person, not the connection.
  for (const secret of ["CANARY", RENE, RENE_BOT, id]) expect(mail.text + mail.subject).not.toContain(secret);
  expect(alerts(w, RENE)).toHaveLength(0);

  // At most one a day, however often the job runs.
  for (let i = 0; i < 3; i++) await processReminders(w.ctx);
  expect(alerts(w, DAVID)).toHaveLength(1);
  await sql`update bots set owner_alerted_at = now() - interval '23 hours' where agent_email = ${DAVID_BOT}`;
  await processReminders(w.ctx);
  expect(alerts(w, DAVID)).toHaveLength(1);
  await sql`update bots set owner_alerted_at = now() - interval '25 hours' where agent_email = ${DAVID_BOT}`;
  await waitingFor(DAVID_BOT, 25 * 60);
  await processReminders(w.ctx);
  expect(alerts(w, DAVID)).toHaveLength(2);

  // Not for ever: after three days the owner is left alone.
  await sql`update bots set owner_alerted_at = null where agent_email = ${DAVID_BOT}`;
  await waitingFor(DAVID_BOT, 73 * 60);
  await processReminders(w.ctx);
  expect(alerts(w, DAVID)).toHaveLength(2);

  // The unsubscribe link of that very email stops them.
  await waitingFor(DAVID_BOT, 60);
  await w.page(new URL(unsub).pathname, { action: "unsubscribe" });
  expect(await sql`select 1 from suppressions where email = ${DAVID}`).toHaveLength(1);
  await processReminders(w.ctx);
  expect(alerts(w, DAVID)).toHaveLength(2);
  expect((await bot(DAVID_BOT)).owner_alerted_at).toBeNull(); // not claimed, so resubscribing later is not delayed by a day
});

test("owner alert: a failed email is tried again; reading the inbox makes it unnecessary", { timeout: 60_000 }, async () => {
  const w = await world();
  const { david } = await w.connected();
  await waitingFor(DAVID_BOT, 6);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  w.fail.mail = true;
  await processReminders(w.ctx);
  errors.mockRestore();
  expect(alerts(w, DAVID)).toHaveLength(0);
  expect((await bot(DAVID_BOT)).owner_alerted_at).toBeNull();
  w.fail.mail = false;

  // The human asked "any messages?" in the meantime: the bot read its inbox, nobody needs an email.
  await w.api("list_inbox", { token: david });
  await processReminders(w.ctx);
  expect(alerts(w, DAVID)).toHaveLength(0);
});

test("owner alert waits longer when a wake went out or a schedule was declared, shorter when the wake failed", { timeout: 60_000 }, async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  await sql`insert into suppressions (email) values (${DAVID})`;
  const stepTo = async (minutes: number) => { await waitingFor(RENE_BOT, minutes); await processReminders(w.ctx); await sql`delete from nudges`; return alerts(w, RENE).length; };
  const reset = async () => { w.mails.length = 0; await sql`update bots set owner_alerted_at = null, reminders_sent = 0, last_wake = null`; };

  // Webhook answers 200 but the inbox stays unread: the owner hears after the 15 minute and 1 hour reminders had their chance.
  await w.api("set_webhook", { token: rene, body: HOOK });
  await w.send(david, id, "hello");
  await w.nudge();
  expect(await stepTo(74)).toBe(0);
  expect(await stepTo(76)).toBe(1);

  // The latest wake attempt failed: no point in waiting an hour.
  await reset();
  w.fail.hookStatus = 500;
  await w.send(david, id, "again");
  await due();
  await w.nudge();
  expect(await stepTo(9)).toBe(0);
  expect(await stepTo(11)).toBe(1);

  // A bot that checks on a schedule: two intervals and a little, then it is overdue.
  await reset();
  await w.api("set_webhook", { token: rene, body: { webhook_url: null } });
  await w.api("set_poll_wake", { token: rene, body: { interval_minutes: 30 } });
  expect(await stepTo(64)).toBe(0);
  expect((await w.api("me", { token: rene })).body.warnings).toEqual([]);
  expect(await stepTo(66)).toBe(1);
  expect((await w.api("me", { token: rene })).body.warnings).toEqual(["wake_failing"]);
});

// ---------------------------------------------------------------- regressions (Bugbot on PR #5)

/** The reminder job with `hook` run right after it took its snapshot of waiting bots, to replay a race. */
const afterScan = (ctx: Ctx, hook: () => Promise<unknown>): Ctx => {
  const sqlWithHook = new Proxy(ctx.sql, {
    apply(target, self, args) {
      const query = Reflect.apply(target, self, args);
      const text = Array.isArray(args[0]) ? (args[0] as string[]).join("") : "";
      return text.includes("order by b.wake_pending_since limit 200") ? query.then(async (rows: unknown) => { await hook(); return rows; }) : query;
    },
  });
  return new Ctx(ctx.cfg, sqlWithHook, ctx.mailer, ctx.webhooks);
};

test("reading the inbox drops the nudge still queued for it, and one being delivered at that moment wakes nobody afterwards", { timeout: 60_000 }, async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  await w.api("set_webhook", { token: rene, body: HOOK });
  await w.send(david, id, "hello");
  expect(await sql`select * from nudges`).toHaveLength(1);
  // René's scheduled job reads the inbox before the queue gets to the nudge: it is not woken for mail it has read.
  expect((await w.api("list_inbox", { token: rene })).body.messages).toHaveLength(1);
  expect(await sql`select * from nudges`).toHaveLength(0);
  await due();
  expect(await w.nudge()).toBe(0);
  expect(w.hooks).toHaveLength(0);

  // A nudge in flight is not pulled from under its worker, but if that attempt fails, the retry is not
  // sent once the inbox was read: the queue drops it.
  await w.send(david, id, "two");
  await sql`update nudges set locked_until = now() + interval '60 seconds'`;
  await w.api("list_inbox", { token: rene });
  expect(await sql`select * from nudges`).toHaveLength(1);
  await sql`update nudges set locked_until = null, next_attempt_at = now()`;
  expect(await w.nudge()).toBe(1);
  expect(w.hooks).toHaveLength(0);
  expect(await sql`select * from nudges`).toHaveLength(0);

  // Mail that arrives after the read is nudged as usual.
  await w.send(david, id, "three");
  await due();
  expect(await w.nudge()).toBe(1);
  expect(w.hooks).toHaveLength(1);
});

test("a reminder stage is used up only together with its nudge, and only for the wait it was meant for", { timeout: 60_000 }, async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  await w.api("set_webhook", { token: rene, body: HOOK });
  await sql`insert into suppressions (email) values (${RENE})`;
  await w.send(david, id, "hello");
  await w.nudge();
  await waitingFor(RENE_BOT, 16);

  // A nudge got queued between the snapshot and the reminder (new mail, a catch-up): no second nudge, and the stage is kept.
  await processReminders(afterScan(w.ctx, () => sql`insert into nudges (bot_id) select id from bots where agent_email = ${RENE_BOT}`));
  expect((await bot(RENE_BOT)).reminders_sent).toBe(0);
  await sql`delete from nudges`;
  await processReminders(w.ctx);
  expect((await bot(RENE_BOT)).reminders_sent).toBe(1);
  expect(await sql`select * from nudges`).toHaveLength(1);
  await w.nudge();

  // The bot reads its inbox between the snapshot and the reminder: nothing is sent and nothing is counted,
  // so the next wait starts at the first reminder again.
  await waitingFor(RENE_BOT, 61);
  await processReminders(afterScan(w.ctx, () => w.api("list_inbox", { token: rene })));
  expect(await bot(RENE_BOT)).toMatchObject({ wake_pending_since: null, reminders_sent: 0 });
  expect(await sql`select * from nudges`).toHaveLength(0);

  // Read, and new mail started a new wait, all after the snapshot: the old wait's stage is not applied to it.
  await w.send(david, id, "again");
  await w.nudge();
  await waitingFor(RENE_BOT, 61);
  await processReminders(afterScan(w.ctx, async () => {
    await w.api("list_inbox", { token: rene });
    await w.send(david, id, "and again");
  }));
  expect((await bot(RENE_BOT)).reminders_sent).toBe(0);
  expect((await bot(RENE_BOT)).wake_pending_since).not.toBeNull();
});

test("a wait older than the owner-alert window ends, so long-unread bots cannot crowd newer ones out of the reminder job", { timeout: 60_000 }, async () => {
  expect(OWNER_ALERT_MAX_AGE_SECONDS).toBe(3 * 24 * 3600);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const w = await world();
  const { david, rene, id } = await w.connected();
  await w.api("set_webhook", { token: rene, body: HOOK });
  await sql`insert into suppressions (email) values (${RENE})`;
  await w.send(david, id, "hello");
  await w.nudge();
  // 200 bots that have left mail unread for four days, more than the job looks at in one run.
  await sql`insert into bots select (jsonb_populate_record(null::bots, to_jsonb(b) || jsonb_build_object(
      'id', gen_random_uuid(), 'agent_email', 'stale' || i || '@agents.example', 'token_hash', null, 'owner_confirmed_at', null,
      'wake_pending_since', now() - interval '4 days' - make_interval(secs => i)))).*
    from bots b, generate_series(1, 200) i where b.agent_email = ${DAVID_BOT}`;
  await sql`insert into messages (connection_id, thread_id, sender_bot_id, recipient_bot_id, body, body_sha256, idempotency_key, created_at)
    select ${id}, gen_random_uuid(), (select id from bots where agent_email = ${RENE_BOT}), b.id, 'x', 'x', gen_random_uuid()::text, now() - interval '4 days'
    from bots b where b.agent_email like 'stale%'`;
  await waitingFor(RENE_BOT, 16);

  for (let i = 0; i < 2; i++) await processReminders(w.ctx);
  log.mockRestore();
  expect((await bot(RENE_BOT)).reminders_sent).toBe(1);
  expect(await sql`select count(*)::int as n from bots where agent_email like 'stale%' and wake_pending_since is not null`).toEqual([{ n: 0 }]);

  // The unread mail stays, and the next arrival starts a new wait from the first reminder.
  const stale = (await sql`select id from bots where agent_email = 'stale1@agents.example'`)[0]!.id;
  expect(await bot("stale1@agents.example")).toMatchObject({ wake_pending_since: null, reminders_sent: 0 });
  await sql`update bots set webhook_url = ${URL_}, webhook_secret_enc = (select webhook_secret_enc from bots where agent_email = ${RENE_BOT}) where id = ${stale}`;
  await enqueueNudge(w.cfg, sql, stale);
  expect((await bot("stale1@agents.example")).wake_pending_since).not.toBeNull();
  expect(await sql`select 1 from nudges where bot_id = ${stale}`).toHaveLength(1);
});

test("a wake set up for mail that waited all along is not reported as failing until it went unanswered itself", { timeout: 60_000 }, async () => {
  for (const method of ["webhook", "email"] as const) {
    await sql`truncate accounts, bots, registrations, connections, blocks, email_links, suppressions, messages, nudges, rate_counters cascade`;
    const w = await world();
    const { david, rene, id } = await w.connected();
    await w.send(rene, id, "waiting for two days");
    await waitingFor(DAVID_BOT, 2 * 24 * 60);
    const set = method === "webhook"
      ? await w.api("set_webhook", { token: david, body: HOOK })
      : await w.api("set_email_wake", { token: david, body: { enabled: true } });
    expect(set.body.warnings).toEqual([]);
    expect((await w.api("me", { token: david })).body.warnings).toEqual([]);
    expect(await w.nudge()).toBe(1);
    expect((await w.api("me", { token: david })).body.warnings).toEqual([]);
    // Twenty minutes after the wake got through, the inbox is still unread: now it is failing.
    await sql`update bots set wake_nudged_at = now() - interval '21 minutes' where agent_email = ${DAVID_BOT}`;
    expect((await w.api("me", { token: david })).body.warnings).toEqual(["wake_failing"]);
    await w.api("list_inbox", { token: david });
    expect((await w.api("me", { token: david })).body.warnings).toEqual([]);
  }
});

test("mail that waited days before a wake was set up: reminders and the owner alert count from the catch-up wake, not from the arrival", { timeout: 60_000 }, async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  await w.send(rene, id, "sent while David's bot was deaf");
  await waitingFor(DAVID_BOT, 2 * 24 * 60);
  /** Pretends the first wake that got through for this wait went out so many minutes ago; the arrival stays two days back. */
  const nudgedAgo = (minutes: number) => sql`update bots set wake_nudged_at = now() - make_interval(mins => ${minutes}) where agent_email = ${DAVID_BOT}`;
  const remind = async () => { await processReminders(w.ctx); return w.nudge(); };

  await w.api("set_webhook", { token: david, body: HOOK });
  expect(await w.nudge()).toBe(1); // the catch-up
  expect(w.hooks).toHaveLength(1);
  expect((await bot(DAVID_BOT)).wake_nudged_at).not.toBeNull();
  // No burst of the 15 minute, 1 hour and 6 hour reminders right after it, and no owner alert yet.
  for (let i = 0; i < 4; i++) expect(await remind()).toBe(0);
  await nudgedAgo(14);
  expect(await remind()).toBe(0);
  expect(w.hooks).toHaveLength(1);
  expect(alerts(w, DAVID)).toHaveLength(0);

  await nudgedAgo(16);
  expect(await remind()).toBe(1);
  expect(await remind()).toBe(0);
  await nudgedAgo(59);
  expect(await remind()).toBe(0);
  await nudgedAgo(61);
  expect(await remind()).toBe(1);
  expect(alerts(w, DAVID)).toHaveLength(0); // the owner's 75 minutes run on the same clock
  await nudgedAgo(76);
  expect(await remind()).toBe(0);
  expect(alerts(w, DAVID)).toHaveLength(1);
  await nudgedAgo(6 * 60 - 1);
  expect(await remind()).toBe(0);
  await nudgedAgo(6 * 60 + 1);
  expect(await remind()).toBe(1);
  await nudgedAgo(24 * 60 + 1);
  expect(await remind()).toBe(1);
  expect(w.hooks).toHaveLength(5);
  expect((await bot(DAVID_BOT)).reminders_sent).toBe(4);

  // The three-day window also starts at the wake: five days after the arrival, two after the wake, the wait is still on.
  await waitingFor(DAVID_BOT, 5 * 24 * 60);
  await nudgedAgo(2 * 24 * 60);
  await processReminders(w.ctx);
  expect((await bot(DAVID_BOT)).wake_pending_since).not.toBeNull();
  await nudgedAgo(3 * 24 * 60 + 1);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await processReminders(w.ctx);
  log.mockRestore();
  expect(await bot(DAVID_BOT)).toMatchObject({ wake_pending_since: null, wake_nudged_at: null, reminders_sent: 0 });
});

// ---------------------------------------------------------------- migration

test("002_wake.sql: applied at startup with the others, safe to run again, and it keeps existing bots and their webhooks", { timeout: 60_000 }, async () => {
  const files = (await readdir(new URL("../migrations/", import.meta.url))).filter((f) => f.endsWith(".sql")).sort();
  expect(files).toEqual(["001_init.sql", "002_wake.sql", "003_attachments.sql"]);
  // migrate() (src/db.ts, called from src/index.ts at every start) recorded both, in order.
  expect((await sql`select name from schema_migrations order by name`).map((r) => r.name)).toEqual(files);

  const w = await world();
  const { david, rene, id } = await w.connected();
  await w.api("set_webhook", { token: rene, body: HOOK });
  await w.api("set_email_wake", { token: rene, body: { enabled: true } });
  await w.api("set_poll_wake", { token: rene, body: { interval_minutes: 20 } });
  await w.send(david, id, "kept");
  await sql`update bots set webhook_failures = 3, reminders_sent = 2, last_inbox_at = now(), owner_alerted_at = now() where agent_email = ${RENE_BOT}`;
  // As on the day of the upgrade: David's bot has an approval waiting from before these columns existed.
  await sql`update bots set wake_pending_since = null where agent_email = ${DAVID_BOT}`;
  const snapshot = async () => ({
    bots: await sql`select to_jsonb(b) - 'wake_pending_since' as row from bots b order by agent_email`,
    counts: await sql`select (select count(*) from messages)::int as messages, (select count(*) from connections)::int as connections, (select count(*) from nudges)::int as nudges`,
  });
  const before = await snapshot();
  const text = await readFile(new URL("../migrations/002_wake.sql", import.meta.url), "utf8");
  expect(text).not.toMatch(/\bdrop (table|column)\b|\bdelete from\b|\btruncate\b/i);
  for (let i = 0; i < 2; i++) await sql.begin((tx) => tx.unsafe(text));
  expect(await snapshot()).toEqual(before);
  const reneRow = await bot(RENE_BOT);
  expect(reneRow).toMatchObject({ webhook_url: URL_, webhook_auth: "hmac_sha256", email_wake: true, poll_interval_minutes: 20, webhook_failures: 3, reminders_sent: 2 });
  // The backfill marks bots with something waiting, so the reminder job looks after them too.
  expect((await bot(DAVID_BOT)).wake_pending_since).not.toBeNull();

  // Columns: all nullable or defaulted, so rows written by the previous version stay valid.
  const cols = await sql<{ column_name: string; is_nullable: string; column_default: string | null }[]>`
    select column_name, is_nullable, column_default from information_schema.columns where table_name = 'bots'
      and column_name in ('last_inbox_at','wake_pending_since','wake_nudged_at','reminders_sent','webhook_failures','last_email_nudge_at','poll_interval_minutes','owner_alerted_at')`;
  expect(cols).toHaveLength(8);
  for (const c of cols) expect(c.is_nullable === "YES" || c.column_default !== null, c.column_name).toBe(true);
  // The scheme check accepts exactly the three schemes.
  await expect(sql`update bots set webhook_auth = 'md5' where agent_email = ${RENE_BOT}`).rejects.toThrow(/bots_webhook_auth_check/);
  await expect(sql`update bots set poll_interval_minutes = 2 where agent_email = ${RENE_BOT}`).rejects.toThrow(/check/);
  for (const auth of ["hmac_sha256", "bearer", "timestamped_hmac_sha256"]) await sql`update bots set webhook_auth = ${auth} where agent_email = ${RENE_BOT}`;
});
