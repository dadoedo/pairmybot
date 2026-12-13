import { expect, test, vi } from "vitest";
import { cleanup, retryConsentEmails } from "../src/worker.js";
import { BASE, DAVID, DAVID_BOT, RENE, RENE_BOT, sql, world } from "./harness.js";

test("both humans approve by POST; GET never approves; claim code connects a target without a bot", async () => {
  const w = await world();
  const david = await w.register(DAVID_BOT, DAVID);
  const req = await w.request(david, RENE, { purpose: "scheduling" });
  const id = req.body.connection.id;
  expect(req.body.connection.status).toBe("pending_requester");
  expect(w.lastMail(DAVID).text).toContain(req.body.pairing_phrase);
  expect(w.mailsTo(RENE)).toHaveLength(0);

  const davidLink = w.link(DAVID);
  const view = await w.page(davidLink);
  for (const s of [DAVID, DAVID_BOT, RENE, "Scheduling", "That wasn", 'method="post"', req.body.pairing_phrase]) expect(view.text).toContain(s);
  expect(await w.status(david, id)).toBe("pending_requester");

  await w.page(davidLink, { action: "approve" });
  expect(await w.status(david, id)).toBe("pending_target");
  expect((await w.api("me", { token: david })).body.bot.owner_verified).toBe(true);
  expect(w.mailsTo(RENE)).toHaveLength(1);

  await w.page(w.link(RENE));
  expect(await w.status(david, id)).toBe("pending_target");
  expect((await w.send(david, id, "early")).body.error.code).toBe("connection_not_active");

  const approved = await w.page(w.link(RENE), { action: "approve", bot: "new" });
  expect(approved.text).toContain(`Set up PairMyBot using the instructions at ${BASE}/agent.md, then accept connection claim code`);
  expect(await w.status(david, id)).toBe("pending_target");
  const code = w.claimCode(approved.text);

  // Only a bot of the invited owner can use the code, and only once.
  expect((await w.api("claim_invite", { token: david, body: { code } })).body.error.code).toBe("owner_mismatch");
  const rene = await w.register(RENE_BOT, RENE);
  expect((await w.api("claim_invite", { token: rene, body: { code } })).body.connection).toMatchObject({
    id, status: "active", direction: "incoming", peer: { owner_email: DAVID, bot_name: "assistant" },
  });
  expect((await w.api("claim_invite", { token: rene, body: { code } })).body.error.code).toBe("invalid_code");
  expect((await w.api("me", { token: rene })).body.bot.owner_verified).toBe(true);
  expect((await w.api("list_inbox", { token: david })).body.new_connections).toHaveLength(1);
  await w.api("ack_messages", { token: david, body: { connection_ids: [id] } });
  expect((await w.api("list_inbox", { token: david })).body.new_connections).toHaveLength(0);
});

test("claim codes last an hour by default (a new bot's registration email can be slow) and the link issues a new one", async () => {
  const w = await world();
  const david = await w.register(DAVID_BOT, DAVID);
  await w.request(david, RENE);
  await w.page(w.link(DAVID), { action: "approve" });
  const link = w.link(RENE);
  const old = w.claimCode((await w.page(link, { action: "approve", bot: "new" })).text);
  const [row] = await sql`select extract(epoch from claim_expires_at - now())::int as ttl from connections`;
  expect(row!.ttl).toBeGreaterThan(3580);
  expect(row!.ttl).toBeLessThanOrEqual(3600);
  expect((await w.page(link)).text).toContain("Waiting for your assistant");
  const short = await world({}, { CLAIM_CODE_TTL_MINUTES: "20" });
  expect(short.cfg.claimCodeTtlSeconds).toBe(1200);
  await sql`update connections set claim_expires_at = now() - interval '1 second'`;
  const rene = await w.register(RENE_BOT, RENE);
  expect((await w.api("claim_invite", { token: rene, body: { code: old } })).body.error.code).toBe("invalid_code");
  const fresh = w.claimCode((await w.page(link, { action: "new_code" })).text);
  expect((await w.api("claim_invite", { token: rene, body: { code: fresh } })).status).toBe(200);
});

test("'that wasn't me' from a claimed owner blocks the impostor bot for good", async () => {
  const w = await world();
  const fake = await w.register("evil@agents.example", DAVID);
  await w.request(fake, RENE);
  await w.page(w.link(DAVID), { action: "not_me" });
  expect((await w.api("me", { token: fake })).status).toBe(401);
  expect(w.mailsTo(RENE)).toHaveLength(0);
  const again = await w.api("verify_bot", { body: await w.startRegistration("evil@agents.example", "other@example.com") });
  expect(again.body.error.code).toBe("bot_disabled");
  // Approving afterwards does nothing.
  await w.page(w.link(DAVID), { action: "approve" });
  expect((await sql`select status from connections`)[0]!.status).toBe("cancelled");
});

test("'that wasn't me' from a confirmed owner cancels and blocks the contact but keeps the bot", async () => {
  const w = await world();
  const { david } = await w.connected();
  await w.request(david, "evil@example.net");
  await w.page(w.link(DAVID), { action: "not_me" });
  expect((await w.request(david, "evil@example.net")).body.error.code).toBe("blocked_by_you");
  expect(w.mailsTo("evil@example.net")).toHaveLength(0);
});

test("target 'that wasn't me' declines, blocks the person and silences later requests", async () => {
  const w = await world();
  const david = await w.register(DAVID_BOT, DAVID);
  const first = await w.request(david, RENE);
  await w.page(w.link(DAVID), { action: "approve" });
  const reneLink = w.link(RENE);
  await w.page(reneLink, { action: "not_me" });
  expect(await w.status(david, first.body.connection.id)).toBe("declined");

  const second = await w.request(david, RENE);
  expect(second.status).toBe(200);
  await w.page(w.link(DAVID), { action: "approve" });
  expect(await w.status(david, second.body.connection.id)).toBe("pending_target");
  expect(w.mailsTo(RENE)).toHaveLength(1);

  await w.page(reneLink, { action: "unblock" });
  expect(await sql`select * from blocks`).toHaveLength(0);
});

test("a bot that only claims the owner's email is never offered as the target, and cannot take a confirmed name", async () => {
  const w = await world();
  await w.register("evil@agents.example", RENE);
  const david = await w.register(DAVID_BOT, DAVID);
  await w.request(david, RENE);
  await w.page(w.link(DAVID), { action: "approve" });
  const view = await w.page(w.link(RENE));
  expect(view.text).not.toContain("evil@agents.example");
  const [evil] = await sql`select id from bots where agent_email = 'evil@agents.example'`;
  expect((await w.page(w.link(RENE), { action: "approve", bot: evil!.id })).status).toBe(400);
  const ok = await w.page(w.link(RENE), { action: "approve", bot: "new" });
  const rene = await w.register(RENE_BOT, RENE);
  await w.api("claim_invite", { token: rene, body: { code: w.claimCode(ok.text) } });
  expect((await w.api("me", { token: rene })).body.bot.name).toBe("assistant");
});

test("a target with several bots picks one; same-named second bot gets a suffix", async () => {
  const w = await world();
  const { rene } = await w.connected();
  await w.request(rene, "eva@example.net");
  // René sets up a second bot with the same name and confirms it.
  const second = await w.register("rene+2@agents.example", RENE, "helper");
  await w.request(second, "zoe@example.net");
  await w.page(w.link(RENE), { action: "approve" });
  expect((await w.api("me", { token: second })).body.bot.name).toBe("helper-2");

  const eva = await w.register("eva@agents.example", "eva2@example.net");
  await w.request(eva, RENE);
  await w.page(w.link("eva2@example.net"), { action: "approve" });
  const view = await w.page(w.link(RENE));
  for (const s of ["<b>helper</b><small>rene@agents.example</small>", "<b>helper-2</b><small>rene+2@agents.example</small>"]) expect(view.text).toContain(s);
  expect(view.text).not.toMatch(/required checked/);
  expect((await w.page(w.link(RENE), { action: "approve" })).status).toBe(400);
  const [pick] = await sql`select id from bots where name = 'helper-2'`;
  await w.page(w.link(RENE), { action: "approve", bot: pick!.id });
  expect((await w.api("list_connections", { token: second, query: { status: "active" } })).body.connections).toHaveLength(1);

  // Naming a bot preselects it.
  const max = await w.register("max@agents.example", "max@example.net");
  await w.request(max, RENE, { bot_name: "helper-2" });
  await w.page(w.link("max@example.net"), { action: "approve" });
  expect((await w.page(w.link(RENE))).text).toMatch(new RegExp(`value="${pick!.id}" required checked`));
});

test("the response does not reveal whether the target exists, unsubscribed, blocked us or is an agent inbox", async () => {
  const w = await world();
  const { david } = await w.connected();
  await w.register("known@agents.example", "known@example.net");
  await sql`insert into suppressions (email) values ('gone@example.net')`;
  await sql`insert into blocks (blocker_email, blocked_email) values ('blocker@example.net', ${DAVID})`;
  const shapes = new Set<string>();
  for (const target of ["known@example.net", "nobody@example.net", "gone@example.net", "blocker@example.net", "known@agents.example"]) {
    const res = await w.request(david, target);
    const view = async () => (await w.api("list_connections", { token: david })).body.connections[0];
    const approved = await w.page(w.link(DAVID), { action: "approve" });
    const mask = (v: unknown) => JSON.stringify(v).replaceAll(target, "T").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "ID")
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "DATE").replaceAll(res.body.pairing_phrase, "PHRASE");
    shapes.add(mask([res.status, res.body, await view(), approved]));
  }
  expect(shapes.size).toBe(1);
  expect(w.mailsTo("gone@example.net").concat(w.mailsTo("blocker@example.net"))).toHaveLength(0);
  expect(w.mailsTo("known@agents.example").every((m) => m.subject.includes("registration"))).toBe(true);
  expect(w.mailsTo("nobody@example.net")).toHaveLength(1);
});

test("one pending request per pair, in both directions", async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  expect((await w.request(david, RENE)).body.connection.id).toBe(id);
  await w.api("revoke_connection", { token: david, body: { connection_id: id } });

  const [a, b] = await Promise.all([w.request(david, RENE), w.request(david, RENE)]);
  expect(a.body.connection.id).toBe(b.body.connection.id);
  await w.page(w.link(DAVID), { action: "approve" });
  expect((await w.request(rene, DAVID)).body.error.code).toBe("pending_request_exists");
  expect((await w.request(david, DAVID)).body.error.code).toBe("cannot_connect_to_self");
  expect((await w.request(david, DAVID_BOT)).body.error.code).toBe("cannot_connect_to_self");
  expect((await w.request(david, "david+bot@agents.example")).body.error.code).toBe("cannot_connect_to_self");
});

test("an alias of the owner's mailbox is a separate person: one human can test both sides", async () => {
  const w = await world();
  const alias = "david+second@example.com";
  const first = await w.register(DAVID_BOT, DAVID);
  const second = await w.register("second@agents.example", alias, "second");
  const id = (await w.request(second, DAVID)).body.connection.id;
  await w.page(w.link(alias), { action: "approve" });
  const approved = await w.page(w.link(DAVID), { action: "approve", bot: "new" });
  expect((await w.api("claim_invite", { token: first, body: { code: w.claimCode(approved.text) } })).body.connection).toMatchObject({ id, status: "active" });
  expect((await w.send(second, id, "hello")).status).toBe(200);
});

test("invite limits: per verified owner per day, and tighter for unconfirmed bots", async () => {
  const w = await world({ invitesPerOwnerPerDay: 2, unconfirmedMailsPerOwnerPerDay: 2 });
  const { david } = await w.connected(); // first invite
  expect((await w.request(david, "a@example.net")).status).toBe(200);
  expect((await w.request(david, "b@example.net")).body.error.code).toBe("invite_limit_reached");

  const fake1 = await w.register("f1@agents.example", "victim@example.net");
  const fake2 = await w.register("f2@agents.example", "victim@example.net");
  const fake3 = await w.register("f3@agents.example", "victim@example.net");
  expect((await w.request(fake1, "a@example.net")).status).toBe(200);
  expect((await w.request(fake1, "b@example.net")).body.error.code).toBe("owner_approval_pending");
  expect((await w.request(fake2, "a@example.net")).status).toBe(200);
  expect((await w.request(fake3, "a@example.net")).body.error.code).toBe("rate_limited");
  expect(w.mailsTo("victim@example.net")).toHaveLength(2);
});

test("unsubscribe: GET does nothing, POST suppresses, and it can be undone", async () => {
  const w = await world();
  const david = await w.register(DAVID_BOT, DAVID);
  await w.request(david, RENE);
  await w.page(w.link(DAVID), { action: "approve" });
  for (const m of w.mails) expect(m.text).toMatch(/\/u\/[\w-]+/);
  expect(w.lastMail(RENE).headers!["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
  const u = w.link(RENE, "u");
  await w.page(u);
  expect(await sql`select * from suppressions`).toHaveLength(0);
  await w.page(u, { "List-Unsubscribe": "One-Click" });
  expect((await sql`select email from suppressions`)[0]!.email).toBe(RENE);

  const max = await w.register("max@agents.example", "max@example.net");
  await w.request(max, RENE);
  await w.page(w.link("max@example.net"), { action: "approve" });
  expect(w.mailsTo(RENE)).toHaveLength(1);
  await w.page(u, { action: "allow" });
  expect(await sql`select * from suppressions`).toHaveLength(0);
});

test("revoke works from either side without a human, and is repeatable", async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  await w.send(david, id, "unread");
  expect((await w.api("revoke_connection", { token: rene, body: { connection_id: id } })).body.connection.status).toBe("revoked");
  expect((await w.api("revoke_connection", { token: rene, body: { connection_id: id } })).status).toBe(200);
  expect((await w.send(david, id, "x")).body.error.code).toBe("connection_not_active");
  expect((await w.api("list_inbox", { token: rene })).body.messages).toHaveLength(0);
  const other = await w.register("x@agents.example", "x@example.net");
  expect((await w.api("revoke_connection", { token: other, body: { connection_id: id } })).body.error.code).toBe("connection_not_found");
});

test("block from a bot: owner scope silences everything, bot scope only that bot", async () => {
  for (const scope of ["owner", "bot"] as const) {
    await sql`truncate accounts, rate_counters, blocks cascade`;
    const w = await world();
    const { rene, id } = await w.connected();
    expect((await w.api("block", { token: rene, body: { connection_id: id, scope } })).body.connection.status).toBe("revoked");
    const before = w.mailsTo(RENE).length;
    const second = await w.register("david+2@agents.example", DAVID, "second");
    await w.request(second, RENE);
    await w.page(w.link(DAVID), { action: "approve" });
    expect(w.mailsTo(RENE).length - before).toBe(scope === "owner" ? 0 : 1);
  }
});

test("owner-level block and disabling a bot work from the email link", async () => {
  const w = await world();
  const { david, rene, id } = await w.connected();
  await w.page(w.link(RENE), { action: "block_owner" });
  expect(await w.status(david, id)).toBe("revoked");
  await w.page(w.link(DAVID), { action: "disable_bot" });
  expect((await w.api("me", { token: david })).status).toBe(401);
  expect((await w.api("me", { token: rene })).status).toBe(200);
  // The owner can set the bot up again, but has to confirm it again.
  const again = await w.register(DAVID_BOT, DAVID);
  expect((await w.api("me", { token: again })).body.bot.owner_verified).toBe(false);
});

test("a mail outage does not use up the recipient's daily cap, and every attempt is logged without addresses", async () => {
  const w = await world({ invitesPerRecipientPerDay: 2 });
  const david = await w.register(DAVID_BOT, DAVID);
  const id = (await w.request(david, RENE)).body.connection.id;
  const lines: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((l: string) => void lines.push(l));
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  w.fail.mail = true;
  await w.page(w.link(DAVID), { action: "approve" });
  for (let i = 0; i < 5; i++) await retryConsentEmails(w.ctx);
  expect((await sql`select mail_held from connections`)[0]!.mail_held).toBe(false);
  w.fail.mail = false;
  await retryConsentEmails(w.ctx);
  spy.mockRestore();
  errors.mockRestore();
  expect(w.mailsTo(RENE)).toHaveLength(1);

  const events = lines.map((l) => JSON.parse(l)).filter((e) => e.event === "consent_mail");
  expect(events.at(0)).toEqual({ level: "info", event: "consent_mail", connection_id: id, to: "target", outcome: "failed" });
  expect(events.at(-1)).toMatchObject({ to: "target", outcome: "sent" });
  expect(lines.join("\n")).not.toMatch(/@|\/c\/|\/u\//);

  // The cap itself still holds: the third invitation that day is held, and the log says why.
  const others = [await w.register("b@agents.example", "b@example.net"), await w.register("c@agents.example", "c@example.net")];
  const held = vi.spyOn(console, "log").mockImplementation((l: string) => void lines.push(l));
  for (const [i, t] of others.entries()) {
    await w.request(t, RENE);
    await w.page(w.link(["b@example.net", "c@example.net"][i]!), { action: "approve" });
  }
  held.mockRestore();
  expect(w.mailsTo(RENE)).toHaveLength(2);
  expect(JSON.parse(lines.at(-1)!)).toMatchObject({ event: "consent_mail", outcome: "held_recipient_limit" });
});

test("failed consent emails are retried; stale requests expire", async () => {
  const w = await world();
  const david = await w.register(DAVID_BOT, DAVID);
  w.fail.mail = true;
  const id = (await w.request(david, RENE)).body.connection.id;
  expect(w.mailsTo(DAVID)).toHaveLength(0);
  w.fail.mail = false;
  await retryConsentEmails(w.ctx);
  await retryConsentEmails(w.ctx);
  expect(w.mailsTo(DAVID)).toHaveLength(1);

  await sql`update connections set expires_at = now() - interval '1 minute'`;
  await w.page(w.link(DAVID), { action: "approve" });
  await cleanup(w.ctx);
  expect(await w.status(david, id)).toBe("expired");
  expect((await w.request(david, RENE)).body.connection.id).not.toBe(id);
});
