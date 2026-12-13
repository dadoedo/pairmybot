import { expect, test } from "vitest";
import { BASE, DAVID, RENE_BOT, sql, world } from "./harness.js";

const LONG_OWNER = "richard.bohmer@outlook.com";
const LONG_AGENT = "david-assistant@agent.pairmybot.com";

/** Every page the server renders for people: consent, waiting, code, unsubscribe, errors. */
async function allPages() {
  const w = await world({ pagePostsPerIpPerHour: 40 });
  const pages: Record<string, { status: number; text: string }> = {};
  const david = await w.register(LONG_AGENT, DAVID);
  const req = await w.request(david, LONG_OWNER, { purpose: "scheduling", note: "Can we find a time for lunch?" });
  const phrase = req.body.pairing_phrase as string;

  const dLink = w.link(DAVID);
  pages["requester confirm"] = await w.page(dLink);
  pages["requester approved"] = await w.page(dLink, { action: "approve" });
  pages["requester waiting"] = await w.page(dLink);

  const rLink = w.link(LONG_OWNER);
  pages["target no bots"] = await w.page(rLink);
  const rene = await w.register(RENE_BOT, LONG_OWNER, "helper");
  pages["target code"] = await w.page(rLink, { action: "approve", bot: "new" });
  pages["target claim"] = await w.page(rLink);
  const claim = await w.api("claim_invite", { token: rene, body: { code: w.claimCode(pages["target code"]!.text) } });
  expect(claim.body.connection.status).toBe("active");

  // René's bot is confirmed now, so a second request offers it for picking.
  const eva = await w.register("eva@agents.example", "eva@example.net");
  await w.request(eva, LONG_OWNER);
  await w.page(w.link("eva@example.net"), { action: "approve" });
  const eLink = w.link(LONG_OWNER);
  pages["target with bots"] = await w.page(eLink);
  pages["target error"] = await w.page(eLink, { action: "approve" });

  pages["connected"] = await w.page(dLink);
  pages["connected target"] = await w.page(rLink);
  pages["connected message"] = await w.page(dLink, { action: "bogus" });
  pages["declined"] = await w.page(dLink, { action: "decline" });
  pages["not connected"] = await w.page(dLink);
  pages["blocked"] = await w.page(dLink, { action: "block_owner" });
  pages["not connected blocked"] = await w.page(dLink);

  const uLink = w.link(LONG_OWNER, "u");
  pages["stop emails"] = await w.page(uLink);
  pages["emails stopped"] = await w.page(uLink, { action: "stop" });
  pages["gone"] = await w.page("/c/nope");
  pages["gone unsubscribe"] = await w.page("/u/nope");

  const slow = await world({ pagePostsPerIpPerHour: 1 });
  await slow.page("/c/nope", { action: "approve" });
  pages["slow down"] = await slow.page("/c/nope", { action: "approve" });
  return { pages, phrase };
}

const actionsIn = (html: string) => [...html.matchAll(/name="action" value="([a-z_]+)"/g)].map((m) => m[1]!).sort();

test("pages use no em dash and no double hyphen", async () => {
  const { pages } = await allPages();
  expect(Object.keys(pages).length).toBeGreaterThan(15);
  for (const [name, p] of Object.entries(pages)) {
    expect(p.text, name).not.toContain("—");
    expect(p.text, name).not.toContain("--");
    expect(p.text, name).not.toContain("BotConnect");
  }
});

test("pages share the homepage header, footer and icons", async () => {
  const { pages } = await allPages();
  for (const [name, p] of Object.entries(pages)) {
    for (const s of [
      '<meta name="viewport" content="width=device-width, initial-scale=1">', '<meta name="robots" content="noindex">',
      'rel="icon" href="/favicon.ico"', 'href="/assets/favicon.png"', 'rel="apple-touch-icon" href="/assets/apple-touch-icon.png"',
      '<a class="brand" href="/"><img src="/assets/favicon.png"', "PairMyBot</a>",
      'href="/agent.md"', 'href="/llms.txt"', 'href="/privacy"', 'href="/terms"', 'href="/"', "MIT license",
      'href="https://github.com/dadoedo/pairmybot"',
    ]) expect(p.text, `${name}: ${s}`).toContain(s);
  }
});

test("pages work under the strict CSP: no scripts, no external loads, same-origin images only", async () => {
  const { pages } = await allPages();
  for (const [name, p] of Object.entries(pages)) {
    const t = p.text;
    expect(t, name).not.toMatch(/<script|<iframe|<object|<embed|@import|url\(|\son[a-z]+=/i);
    expect(t, name).not.toMatch(/<link[^>]+stylesheet/i);
    expect([...t.matchAll(/<style/g)], name).toHaveLength(1);
    for (const [, url] of t.matchAll(/\s(?:href|src|action)="([^"]*)"/g)) {
      expect(url, `${name}: ${url}`).toMatch(/^(\/[a-z./-]*|https:\/\/github\.com\/dadoedo\/pairmybot)$/);
    }
    for (const [, src] of t.matchAll(/<img[^>]*\ssrc="([^"]*)"/g)) expect(src, name).toMatch(/^\/assets\/[a-z-]+\.png$/);
    expect(t, name).not.toContain(BASE.replace("https://", "http://"));
  }
});

test("pages show who, which assistant, the check phrase and a clear primary action", async () => {
  const { pages, phrase } = await allPages();
  const confirm = pages["requester confirm"]!.text;
  for (const s of [phrase, "Check phrase", DAVID, LONG_AGENT, LONG_OWNER, "Scheduling and calendars", "Note from the assistant", "Can we find a time for lunch?", "Yes, approve"]) expect(confirm).toContain(s);
  const target = pages["target with bots"]!.text;
  for (const s of ["eva@example.net", "eva@agents.example", LONG_OWNER, "Which of your assistants?", "Another assistant", `<b>helper</b><small>${RENE_BOT}</small>`]) expect(target).toContain(s);
  expect(target.match(/type="radio" name="bot"/g)).toHaveLength(2);
  expect(target).toMatch(/value="new" required/);
  expect(pages["target no bots"]!.text).toContain('<input type="hidden" name="bot" value="new">');
  expect(pages["requester waiting"]!.text).toContain(`Waiting for <b>${LONG_OWNER}</b> to approve. You can close this tab.`);
  expect(pages["target code"]!.text).toContain(`Set up PairMyBot using the instructions at ${BASE}/agent.md, then accept connection claim code`);
  // One solid primary button per screen that needs a decision, never on the others.
  for (const name of ["requester confirm", "target with bots", "target no bots", "target claim", "stop emails"]) {
    expect(pages[name]!.text.match(/class="primary"/g), name).toHaveLength(1);
  }
  for (const name of ["requester waiting", "connected", "not connected", "target code", "emails stopped", "gone"]) {
    expect(pages[name]!.text, name).not.toContain('class="primary"');
  }
});

test("every action button is still there for the states that had it", async () => {
  const { pages } = await allPages();
  const has = (name: string) => actionsIn(pages[name]!.text);
  expect(has("requester confirm")).toEqual(["approve", "decline", "not_me"]);
  expect(has("requester waiting")).toEqual(["decline", "disable_bot", "not_me"]);
  expect(has("target no bots")).toEqual(["approve", "block_bot", "decline", "not_me"]);
  expect(has("target with bots")).toEqual(["approve", "block_bot", "decline", "not_me"]);
  expect(has("target claim")).toEqual(["decline", "new_code", "not_me"]);
  expect(has("connected")).toEqual(["block_bot", "block_owner", "decline", "disable_bot"]);
  expect(has("connected target")).toEqual(["block_bot", "block_owner", "decline", "disable_bot"]);
  expect(has("not connected")).toEqual(["block_owner", "disable_bot"]);
  expect(has("not connected blocked")).toEqual(["disable_bot", "unblock"]);
  expect(has("stop emails")).toEqual(["stop"]);
  expect(has("emails stopped")).toEqual(["allow"]);
  // Actions are real POST forms, and the quiet ones never sit inside the bot picker form.
  for (const name of ["requester confirm", "target with bots", "connected"]) expect(pages[name]!.text).toContain('<form method="post"');
  expect(pages["target with bots"]!.text).toMatch(/<form method="post">\s*<fieldset>[\s\S]*?class="primary"[\s\S]*?<\/form>/);
  expect(pages["target with bots"]!.text).not.toMatch(/<fieldset>(?:(?!<\/form>)[\s\S])*name="action" value="decline"/);
});

test("outcome messages: successes get a check, errors stay neutral, statuses are kept", async () => {
  const { pages } = await allPages();
  expect(pages["requester approved"]!.text).toContain('<p class="notice" role="status"><span>Thank you, approved.</span>');
  expect(pages["declined"]!.text).toMatch(/<p class="notice" role="status"><svg class="ok"/);
  expect(pages["declined"]!.text).toContain("<span>Done.</span>");
  expect(pages["blocked"]!.text).toContain("<span>Blocked.</span>");
  for (const name of ["target error", "connected message"]) {
    expect(pages[name]!.status, name).toBe(400);
    expect(pages[name]!.text, name).toMatch(/<p class="notice" role="status"><span>/);
  }
  expect(pages["target error"]!.text).toContain("Please choose one of your assistants.");
  expect(pages["requester approved"]!.status).toBe(200);
  expect(pages["gone"]!.status).toBe(404);
  expect(pages["gone unsubscribe"]!.status).toBe(404);
  expect(pages["slow down"]!.status).toBe(429);
  expect(pages["slow down"]!.text).toContain("Too many requests.");
});

test("the check mark is only for confirmations", async () => {
  const { pages } = await allPages();
  const checks = (name: string) => (pages[name]!.text.match(/<svg class="ok"/g) ?? []).length;
  expect(checks("requester waiting")).toBe(1);
  expect(checks("connected")).toBe(1);
  expect(checks("emails stopped")).toBe(1);
  for (const name of ["requester confirm", "target with bots", "not connected", "target code", "gone", "slow down", "stop emails"]) expect(checks(name), name).toBe(0);
  // A notice only adds its own check where the heading has none, and error notices never have one.
  expect(checks("requester approved")).toBe(1);
  expect(checks("declined")).toBe(1);
  expect(checks("target error")).toBe(0);
  expect(await sql`select 1 from blocks`).toHaveLength(1);
});
