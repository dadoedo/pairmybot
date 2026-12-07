import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Hono } from "hono";
import { createTransport } from "nodemailer";
import { expect, test, vi } from "vitest";
import { routes } from "../src/api.js";
import { loadConfig } from "../src/config.js";
import { DOC_FILES, DOCS_DIR } from "../src/docs.js";
import { ERRORS } from "../src/errors.js";
import { clientIp } from "../src/http.js";
import { createMailer } from "../src/mailer.js";
import { BASE, world } from "./harness.js";

vi.mock("nodemailer", () => ({ createTransport: vi.fn(() => ({ sendMail: async () => { throw Object.assign(new Error("pass=hunter2"), { code: "EAUTH", responseCode: 535 }); } })) }));

test("docs are rendered from env, with no placeholder left and no hardcoded host in the sources", async () => {
  const w = await world();
  for (const [path, file] of Object.entries(DOC_FILES)) {
    expect(await readFile(new URL(file, DOCS_DIR), "utf8")).not.toContain("stredan");
    const res = await w.app.request(path);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain(BASE);
    expect(text).not.toContain("{{");
  }
  expect(await (await w.app.request("/")).text()).toContain("AI agent? Read");
  expect(await (await w.app.request("/agent.md")).text()).toContain("email from `bot@stredan.sk`");
});

test("v1 docs are pinned and agent.md is the current version", async () => {
  // A failure here means a published v1 file changed. After launch, add a v2 instead of updating the hashes.
  const read = (f: string) => readFile(new URL(f, DOCS_DIR), "utf8");
  for (const line of (await read("v1.sha256")).trim().split("\n")) {
    const [hash, file] = line.split(/\s+/);
    expect(createHash("sha256").update(await read(file!)).digest("hex"), file).toBe(hash);
  }
  expect(await read("agent.md")).toBe(await read("agent/v1.md"));
  expect((await read("agent.md")).length / 3.5).toBeLessThan(2000); // rough token count
});

test("agent.md sets up the webhook first, and every token path is per bot", async () => {
  const text = await readFile(new URL("agent.md", DOCS_DIR), "utf8");
  const order = ["/v1/me", "/v1/register_bot", "/v1/verify_bot", "`BotConnect inbox`", "/v1/set_webhook", "/v1/test_wake", "/agent/v1/skill.md", "/v1/request_connection", "set_email_wake"];
  const at = order.map((s) => text.indexOf(s));
  expect(at).not.toContain(-1);
  expect(at).toEqual([...at].sort((a, b) => a - b));
  expect(text + (await readFile(new URL("agent/v1/skill.md", DOCS_DIR), "utf8"))).not.toContain(".botconnect/token");
});

test("docs only mention endpoints and error codes that exist", async () => {
  const text = (await Promise.all(["agent.md", "agent/v1/skill.md"].map((f) => readFile(new URL(f, DOCS_DIR), "utf8")))).join("\n");
  const ops = new Set(routes.map((r) => r.path.slice(4)));
  for (const m of text.matchAll(/(?:\/v1\/|\bbc '?)([a-z]+_?[a-z_]*)/g)) if (m[1] !== "skill") expect(ops, m[0]).toContain(m[1]);
  for (const table of text.split("## Errors").slice(1)) {
    for (const row of table.matchAll(/^\| (`.*?) \|/gm)) for (const c of row[1]!.matchAll(/`([a-z_]+)`/g)) expect(Object.keys(ERRORS)).toContain(c[1]);
  }
});

test("openapi.json lists every served /v1 route", async () => {
  const w = await world();
  const doc = (await (await w.app.request("/openapi.json")).json()) as { paths: Record<string, Record<string, any>>; servers: unknown };
  const served = w.app.routes.filter((r) => r.path.startsWith("/v1/")).map((r) => `${r.method.toLowerCase()} ${r.path}`);
  const documented = Object.entries(doc.paths).flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m} ${p}`));
  expect(documented.sort()).toEqual(served.sort());
  expect(doc.servers).toEqual([{ url: BASE }]);
  const reg = doc.paths["/v1/register_bot"]!.post.requestBody.content["application/json"].schema;
  expect(reg.properties.owner_email).toMatchObject({ type: "string", format: "email" });
  expect(doc.paths["/v1/list_inbox"]!.get.parameters[0]).toMatchObject({ name: "limit", required: false, schema: { type: "integer" } });
});

test("health check and security headers", async () => {
  const w = await world();
  const res = await w.app.request("/healthz");
  expect(await res.json()).toEqual({ ok: true });
  expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  const bad = await w.app.request("/c/nope");
  expect([bad.status, bad.headers.get("referrer-policy"), bad.headers.get("cache-control")]).toEqual([404, "no-referrer", "no-store"]);
});

test("X-Forwarded-For counts only from a private-network proxy when TRUST_PROXY is on", async () => {
  const ip = async (trustProxy: boolean, remoteAddress: string) => {
    const app = new Hono().get("/", (c) => c.text(clientIp(c, { trustProxy })));
    const res = await app.request("/", { headers: { "x-forwarded-for": "6.6.6.6, 9.9.9.9" } }, { incoming: { socket: { remoteAddress } } });
    return res.text();
  };
  expect(await ip(true, "::ffff:172.18.0.5")).toBe("9.9.9.9");
  expect(await ip(false, "172.18.0.5")).toBe("172.18.0.5");
  expect(await ip(true, "8.8.8.8")).toBe("8.8.8.8");
});

test("mail transport is chosen by MAIL_TRANSPORT only; smtp requires STARTTLS by default and hides server replies", async () => {
  const env = { PUBLIC_BASE_URL: BASE, DATABASE_URL: "x", ENCRYPTION_KEY: Buffer.alloc(32).toString("base64"), MAIL_FROM: "a@b.co" };
  expect(loadConfig({ ...env, RESEND_API_KEY: "k" }).mail.transport).toBe("console");
  expect(loadConfig({ ...env, MAIL_TRANSPORT: "resend", RESEND_API_KEY: "k" }).mail.transport).toBe("resend");
  expect(() => loadConfig({ ...env, MAIL_TRANSPORT: "smtp" })).toThrow("SMTP_HOST");
  expect(() => loadConfig({ ...env, MAIL_TRANSPORT: "pigeon" })).toThrow("MAIL_TRANSPORT");
  const mailer = createMailer(loadConfig({ ...env, MAIL_TRANSPORT: "smtp", SMTP_HOST: "smtp.example.com", SMTP_USER: "u", SMTP_PASS: "hunter2" }));
  expect(createTransport).toHaveBeenCalledWith(expect.objectContaining({ port: 587, secure: false, requireTLS: true, auth: { user: "u", pass: "hunter2" } }));
  await expect(mailer.send({ to: "x@y.co", subject: "", text: "" })).rejects.toThrow("SMTP send failed (EAUTH 535)");
});
