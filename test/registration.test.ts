import { expect, test } from "vitest";
import { DAVID, DAVID_BOT, RENE, sql, world } from "./harness.js";

test("code goes only to the agent inbox, verify returns a token that is stored hashed", async () => {
  const w = await world();
  const token = await w.register(DAVID_BOT, DAVID);
  expect(w.mails.map((m) => m.to)).toEqual([DAVID_BOT]);
  expect(w.mails[0]!.text).toContain("/u/");
  const me = await w.api("me", { token });
  expect(me.body.bot).toEqual({ name: "assistant", agent_email: DAVID_BOT, owner_email: DAVID, owner_verified: false });
  const [bot] = await sql`select * from bots`;
  expect(JSON.stringify(bot)).not.toContain(token);
});

test("rejects owner == agent (also via aliases), bad names and bad emails", async () => {
  const w = await world();
  const reg = (agent_email: string, owner_email: string, bot_name = "a") => w.api("register_bot", { body: { agent_email, owner_email, bot_name } });
  expect((await reg("a@x.com", "a@x.com")).body.error.code).toBe("owner_is_agent");
  expect((await reg("a+bot@x.com", "A@x.com")).body.error.code).toBe("owner_is_agent");
  expect((await reg("d.a@gmail.com", "da+1@googlemail.com")).body.error.code).toBe("owner_is_agent");
  for (const name of ["Has Space", "UPPER", "", "x".repeat(33), "a\nb"]) {
    expect((await reg(DAVID_BOT, DAVID, name)).body.error).toMatchObject({ code: "invalid_request", fields: ["bot_name"] });
  }
  expect((await reg("<b>@x.com", DAVID)).body.error.fields).toEqual(["agent_email"]);
  expect(w.mails).toHaveLength(0);
});

test("codes are single use, limited to 5 attempts and expire", async () => {
  const w = await world();
  const first = await w.startRegistration(DAVID_BOT, DAVID);
  expect((await w.api("verify_bot", { body: first })).status).toBe(200);
  expect((await w.api("verify_bot", { body: first })).body.error.code).toBe("invalid_code");

  const second = await w.startRegistration(DAVID_BOT, DAVID);
  for (let i = 0; i < 5; i++) await w.api("verify_bot", { body: { ...second, code: "AAAA-AAAA" } });
  expect((await w.api("verify_bot", { body: second })).body.error.code).toBe("invalid_code");

  const third = await w.startRegistration(DAVID_BOT, DAVID);
  await sql`update registrations set expires_at = now() - interval '1 second'`;
  expect((await w.api("verify_bot", { body: third })).body.error.code).toBe("invalid_code");
});

test("codes outlive greylisting: an hour by default, and registering again keeps the earlier code valid", async () => {
  const w = await world();
  const body = { agent_email: DAVID_BOT, bot_name: "assistant", owner_email: DAVID };
  const first = await w.api("register_bot", { body });
  expect(first.body.expires_in_seconds).toBe(3600);
  const firstMail = w.lastMail(DAVID_BOT).text;
  expect(firstMail).toContain("valid for 60 minutes");
  expect(firstMail).toContain(`Registration id: ${first.body.registration_id}`);
  // The bot gave up waiting and registered again; then the first, delayed email arrives.
  await w.api("register_bot", { body });
  await sql`update registrations set created_at = created_at - interval '40 minutes', expires_at = expires_at - interval '40 minutes'`;
  const code = /code: ([A-Z0-9-]+)/.exec(firstMail)![1]!;
  expect((await w.api("verify_bot", { body: { registration_id: first.body.registration_id, code } })).status).toBe(200);

  const short = await world({}, { REGISTRATION_CODE_TTL_MINUTES: "15" });
  expect((await short.api("register_bot", { body: { ...body, agent_email: "other@agents.example" } })).body.expires_in_seconds).toBe(900);
  expect(short.lastMail("other@agents.example").text).toContain("valid for 15 minutes");
});

test("a GET on a POST operation says to check the method and body", async () => {
  const w = await world();
  const res = await w.app.request("/v1/test_wake");
  expect(res.status).toBe(404);
  expect(((await res.json()) as { error: { code: string; message: string } }).error).toMatchObject({ code: "not_found", message: expect.stringContaining("JSON body") });
});

test("registering again recovers the bot; rotate replaces the token", async () => {
  const w = await world();
  const { david, id } = await w.connected();
  const again = await w.register(DAVID_BOT, DAVID, "other-name");
  expect((await w.api("me", { token: david })).body.error.code).toBe("unauthorized");
  expect((await w.api("me", { token: again })).body.bot).toMatchObject({ name: "assistant", owner_verified: true });
  expect(await w.status(again, id)).toBe("active");

  const rotated = (await w.api("rotate_token", { token: again })).body.token;
  expect((await w.api("me", { token: again })).status).toBe(401);
  expect((await w.api("me", { token: rotated })).status).toBe(200);

  // A confirmed bot cannot be moved to another owner.
  expect((await w.api("verify_bot", { body: await w.startRegistration(DAVID_BOT, RENE) })).body.error.code).toBe("owner_mismatch");
});

test("an unconfirmed bot can correct its owner email; a verified human address cannot become an agent inbox", async () => {
  const w = await world();
  await w.register(DAVID_BOT, "typo@example.com");
  const token = await w.register(DAVID_BOT, DAVID);
  expect((await w.api("me", { token })).body.bot.owner_email).toBe(DAVID);
  await w.request(token, RENE);
  await w.page(w.link(DAVID), { action: "approve" });
  expect((await w.api("verify_bot", { body: await w.startRegistration(DAVID, "x@example.net") })).body.error.code).toBe("agent_email_not_allowed");
});

test("registration limits per mailbox and per IP, and reports mail failures", async () => {
  const w = await world({ registerPerAgentPerHour: 2 });
  const reg = (agent_email: string) => w.api("register_bot", { body: { agent_email, owner_email: DAVID, bot_name: "a" } });
  await reg("a+1@x.com");
  await reg("a+2@x.com");
  expect((await reg("a+3@x.com")).body.error).toMatchObject({ code: "rate_limited", retry_after_seconds: expect.any(Number) });
  w.fail.mail = true;
  expect((await reg("b@x.com")).body.error.code).toBe("email_unavailable");
  const strict = await world({ registerPerIpPerHour: 1 });
  await sql`truncate rate_counters`;
  await strict.startRegistration("c@x.com", DAVID);
  expect((await strict.api("register_bot", { body: { agent_email: "d@x.com", owner_email: DAVID, bot_name: "a" } })).status).toBe(429);
});
