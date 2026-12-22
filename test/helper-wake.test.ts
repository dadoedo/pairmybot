import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { afterEach, expect, test, vi } from "vitest";
import * as h from "../docs-site/agent/v4/pairmybot.mjs";
import { SIGNATURE_HEADER } from "../src/webhook.js";
import { DAVID, DAVID_BOT, sql, world } from "./harness.js";

const HELPER = fileURLToPath(new URL("../docs-site/agent/v4/pairmybot.mjs", import.meta.url));
const URL_ = "https://hooks.example.com/r/1";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

/** Everything the helper printed, on stdout and stderr together, and the JSON it is. */
interface Run { code: number | null; out: any; printed: string }

function run(args: string[], env: Record<string, string | undefined>): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HELPER, ...args], { env: { PATH: process.env.PATH, ...env } as NodeJS.ProcessEnv });
    let printed = "";
    child.stdout.on("data", (d) => (printed += d));
    child.stderr.on("data", (d) => (printed += d));
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        resolve({ code, out: JSON.parse(printed), printed });
      } catch {
        reject(new Error(`helper printed non-JSON: ${printed}`));
      }
    });
    child.stdin.end();
  });
}

async function setup() {
  const logs: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
  cleanups.push(async () => spy.mockRestore());
  const w = await world({ wakeTestsPerBotPerHour: 100 });
  const server = serve({ fetch: w.app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise((r) => server.once("listening", r));
  cleanups.push(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const home = await mkdtemp(join(tmpdir(), "pairmybot-wake-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const token = await w.register(DAVID_BOT, DAVID, "assistant", { key: false });
  await mkdir(join(home, "assistant"), { recursive: true, mode: 0o700 });
  await writeFile(join(home, "assistant", "token"), `${token}\n`, { mode: 0o600 });
  const printed: string[] = [];
  const pmb = async (args: string[], env: Record<string, string | undefined> = {}) => {
    const r = await run(["--bot", "assistant", ...args], { PAIRMYBOT_HOME: home, ...env });
    printed.push(r.printed);
    return r;
  };
  expect((await pmb(["init", "--base-url", base])).code).toBe(0);
  const secretFile = join(home, "assistant", "webhook_secret");
  /** Fails if a secret shows up anywhere it must not: helper output, server logs, the database. */
  const neverShown = async (secret: string) => {
    expect(printed.join("\n"), "helper output").not.toContain(secret);
    expect(logs.join("\n"), "server log").not.toContain(secret);
    const tables = await sql<{ t: string }[]>`select tablename as t from pg_tables where schemaname = 'public'`;
    const rows = await Promise.all(tables.map(({ t }) => sql.unsafe(`select to_jsonb(x)::text as row from ${t} x`)));
    expect(rows.flat().map((r) => r.row).join("\n"), "database").not.toContain(secret);
  };
  return { w, base, home, token, pmb, secretFile, neverShown, printed };
}

test("wake secret: 64 hex digits in a mode 600 file with no line break; only the path and header name are printed", { timeout: 60_000 }, async () => {
  const { pmb, secretFile, neverShown, w } = await setup();
  // Nothing to register yet.
  const early = await pmb(["wake", "webhook", URL_]);
  expect(early).toMatchObject({ code: 1, out: { error: { code: "secret_missing" } } });
  expect(w.hooks).toHaveLength(0);

  const made = await pmb(["wake", "secret"]);
  expect(made.code).toBe(0);
  expect(made.out).toMatchObject({ ok: true, created: true, secret_file: secretFile, signature_header: "X-PairMyBot-Signature", signature_format: "t=<unix seconds>,v1=<hex HMAC-SHA256 of t.body>" });
  expect(Object.keys(made.out).sort()).toEqual(["created", "next", "ok", "secret_file", "signature_format", "signature_header"]);
  const raw = await readFile(secretFile);
  // Exactly the key and nothing else: whatever reads the file as a whole gets the right HMAC key.
  expect(raw.toString("latin1")).toMatch(/^[0-9a-f]{64}$/);
  expect(raw.length).toBe(64);
  expect((await stat(secretFile)).mode & 0o777).toBe(0o600);
  expect((await stat(join(secretFile, ".."))).mode & 0o777).toBe(0o700);
  const first = raw.toString();

  // Safe to repeat: the file is kept, and a file whose mode was loosened is tightened again.
  await chmod(secretFile, 0o644);
  expect((await pmb(["wake", "secret"])).out).toMatchObject({ ok: true, created: false, secret_file: secretFile });
  expect(await readFile(secretFile, "utf8")).toBe(first);
  expect((await stat(secretFile)).mode & 0o777).toBe(0o600);

  // Rotation makes a different secret; a damaged file is replaced too.
  expect((await pmb(["wake", "secret", "--rotate"])).out.created).toBe(true);
  const second = await readFile(secretFile, "utf8");
  expect(second).toMatch(/^[0-9a-f]{64}$/);
  expect(second).not.toBe(first);
  await writeFile(secretFile, "");
  expect((await pmb(["wake", "secret"])).out.created).toBe(true);
  const third = await readFile(secretFile, "utf8");
  expect(third).toMatch(/^[0-9a-f]{64}$/);
  for (const s of [first, second, third]) await neverShown(s);
});

test("wake webhook: registers the file's secret with the timestamped scheme, tests it, and never shows the secret", { timeout: 60_000 }, async () => {
  const { pmb, secretFile, neverShown, w, token } = await setup();
  await pmb(["wake", "secret"]);
  const secret = await readFile(secretFile, "utf8");

  const ok = await pmb(["wake", "webhook", URL_]);
  expect(ok.code).toBe(0);
  expect(ok.out).toEqual({ ok: true, channel: "webhook", delivered: true, http_status: 200, auth: "timestamped_hmac_sha256", wake: { webhook: true, email: false, poll: false }, warnings: [], secret_file_deleted: true });
  // The server has the secret now, so the helper deleted its file.
  await expect(stat(secretFile)).rejects.toThrow();
  // What reached the receiver is signed with exactly the file's content.
  expect(w.hooks).toHaveLength(1);
  const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(w.hooks[0]!.headers[SIGNATURE_HEADER]!)!;
  expect(v1).toBe(createHmac("sha256", secret).update(`${t}.${w.hooks[0]!.body}`).digest("hex"));
  expect((await sql`select webhook_auth, webhook_url from bots where agent_email = ${DAVID_BOT}`)[0]).toEqual({ webhook_auth: "timestamped_hmac_sha256", webhook_url: URL_ });

  // The receiver rejects it (wrong secret on its side): reported, with what to do, exit code still 0 as the command itself worked.
  // The file is kept, so the same command can be retried once the receiver has it.
  await pmb(["wake", "secret"]);
  const retrySecret = await readFile(secretFile, "utf8");
  w.fail.hookStatus = 401;
  const refused = await pmb(["wake", "webhook", URL_]);
  expect(refused.out).toMatchObject({ ok: false, delivered: false, http_status: 401, next: [expect.stringContaining("same secret and header")] });
  expect(refused.out).not.toHaveProperty("secret_file_deleted");
  expect(await readFile(secretFile, "utf8")).toBe(retrySecret);
  w.fail.hookStatus = 200;
  expect((await pmb(["wake", "webhook", URL_])).out).toMatchObject({ delivered: true, secret_file_deleted: true });

  // After a rotation the same command registers the new secret.
  await pmb(["wake", "secret", "--rotate"]);
  const rotated = await readFile(secretFile, "utf8");
  expect((await pmb(["wake", "webhook", URL_])).out.delivered).toBe(true);
  const last = w.hooks.at(-1)!;
  const [, t2, v2] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(last.headers[SIGNATURE_HEADER]!)!;
  expect(v2).toBe(createHmac("sha256", rotated).update(`${t2}.${last.body}`).digest("hex"));

  // A secret can never be given on the command line, so it cannot end up in a process list or a transcript.
  const onArgv = await pmb(["wake", "webhook", URL_, "SECRET-ON-ARGV-123456"]);
  expect(onArgv).toMatchObject({ code: 1, out: { error: { code: "usage" } } });
  expect(onArgv.printed).not.toContain("SECRET-ON-ARGV");
  for (const bad of [["wake", "webhook"], ["wake", "webhook", "not a url"], ["wake", "webhook", "http://hooks.example.com/r/1"], ["wake", "webhook", URL_, "--auth", "md5"], ["wake"], ["wake", "nonsense"], ["wake", "status", "extra"]]) {
    expect((await pmb(bad)).out.error.code, bad.join(" ")).toBe("usage");
  }
  // A URL the server refuses: covered, with the file kept, in the deletion test below.

  await neverShown(secret);
  await neverShown(retrySecret);
  await neverShown(rotated);
  expect((await w.api("me", { token })).body.warnings).toEqual([]);
});

test("wake webhook with a platform's own secret: --secret-env and --secret-file, never printed; an empty variable is secret_not_synced", { timeout: 60_000 }, async () => {
  const { pmb, neverShown, w, home, secretFile } = await setup();
  // Our own file is there too; neither --secret-env nor a platform's --secret-file may touch it.
  await pmb(["wake", "secret"]);
  const own = await readFile(secretFile, "utf8");
  const ENV_SECRET = "envSecret_3f9a1c77d2";
  const FILE_SECRET = "fileSecret_8b1e04aa55";

  // The incident: the platform announced a variable that is not on the box yet.
  for (const env of [{}, { ROUTINE_WEBHOOK_SECRET_96C: "" }]) {
    const r = await pmb(["wake", "webhook", URL_, "--auth", "hmac_sha256", "--secret-env", "ROUTINE_WEBHOOK_SECRET_96C"], env);
    expect(r).toMatchObject({ code: 1, out: { error: { code: "secret_not_synced", message: expect.stringContaining("ROUTINE_WEBHOOK_SECRET_96C") } } });
  }
  expect(w.hooks).toHaveLength(0);
  expect((await sql`select webhook_url from bots where agent_email = ${DAVID_BOT}`)[0]!.webhook_url).toBeNull();

  const viaEnv = await pmb(["wake", "webhook", URL_, "--auth", "hmac_sha256", "--secret-env", "ROUTINE_WEBHOOK_SECRET_96C"], { ROUTINE_WEBHOOK_SECRET_96C: ENV_SECRET });
  expect(viaEnv.out).toMatchObject({ ok: true, delivered: true, auth: "hmac_sha256" });
  expect(viaEnv.out).not.toHaveProperty("secret_file_deleted");
  expect(await readFile(secretFile, "utf8")).toBe(own);
  expect(w.hooks.at(-1)!.headers).toEqual({ "x-hub-signature-256": `sha256=${createHmac("sha256", ENV_SECRET).update(w.hooks.at(-1)!.body).digest("hex")}` });

  // From a file the platform wrote, here with the line break an editor leaves: it is not part of the secret.
  const file = join(home, "platform-secret");
  await writeFile(file, `${FILE_SECRET}\n`);
  const viaFile = await pmb(["wake", "webhook", URL_, "--auth", "bearer", "--secret-file", file]);
  expect(viaFile.out).toMatchObject({ ok: true, delivered: true, auth: "bearer" });
  // The platform's file belongs to the platform: never deleted.
  expect(viaFile.out).not.toHaveProperty("secret_file_deleted");
  expect(await readFile(file, "utf8")).toBe(`${FILE_SECRET}\n`);
  expect(await readFile(secretFile, "utf8")).toBe(own);
  expect(w.hooks.at(-1)!.headers).toEqual({ authorization: `Bearer ${FILE_SECRET}` });

  // Mistakes: a value where a name belongs, both sources at once, a missing file, a secret the server would refuse.
  const value = await pmb(["wake", "webhook", URL_, "--secret-env", "not-a-name!VALUE"]);
  expect(value.out.error.code).toBe("usage");
  expect(value.printed).not.toContain("VALUE");
  expect((await pmb(["wake", "webhook", URL_, "--secret-env", "X", "--secret-file", file], { X: ENV_SECRET })).out.error.code).toBe("usage");
  expect((await pmb(["wake", "webhook", URL_, "--secret-file", join(home, "nope")])).out.error.code).toBe("secret_missing");
  const spaced = await pmb(["wake", "webhook", URL_, "--auth", "bearer", "--secret-env", "X"], { X: "has spaces in it" });
  expect(spaced.out.error.code).toBe("bad_secret");
  expect(spaced.printed).not.toContain("has spaces");

  await neverShown(ENV_SECRET);
  await neverShown(FILE_SECRET);
  await neverShown(own);
});

test("wake email, wake poll and wake status; the inbox passes the server's warnings on", { timeout: 60_000 }, async () => {
  const { pmb, w, token } = await setup();
  // Nothing set up: status says so, with a fixed hint, and so does the inbox.
  const deaf = await pmb(["wake", "status"]);
  expect(deaf.code).toBe(0);
  expect(deaf.out).toMatchObject({ ok: false, wake: { webhook: false, email: false, poll: false }, warnings: ["no_wake_configured"], has_secret_file: false, next: [expect.stringContaining("Fix wake")] });
  expect((await pmb(["inbox"])).out.warnings).toEqual(["no_wake_configured"]);

  const email = await pmb(["wake", "email"]);
  expect(email.out).toEqual({ ok: true, channel: "email", delivered: true, http_status: null, wake: { webhook: false, email: true, poll: false }, warnings: [] });
  expect(w.mails.filter((m) => m.to === DAVID_BOT && m.subject === "PairMyBot nudge")).toHaveLength(1);
  expect((await pmb(["wake", "status"])).out).toMatchObject({ ok: true, warnings: [] });
  // A healthy bot's inbox output has no warnings key at all, as before.
  expect((await pmb(["inbox"])).out).not.toHaveProperty("warnings");
  expect((await pmb(["wake", "email", "--off"])).out).toMatchObject({ ok: true, wake: { email: false }, warnings: ["no_wake_configured"] });

  // An agent inbox that unsubscribed: turned on, but reported as not working, and no email is attempted.
  await sql`insert into suppressions (email) values (${DAVID_BOT})`;
  const sup = await pmb(["wake", "email"]);
  expect(sup.out).toMatchObject({ ok: false, delivered: false, warnings: ["agent_email_suppressed", "no_wake_configured"] });
  expect(sup.out.next.join(" ")).toContain("Tell your human");
  expect(w.mails.filter((m) => m.to === DAVID_BOT && m.subject === "PairMyBot nudge")).toHaveLength(1);
  await sql`delete from suppressions`;
  await pmb(["wake", "email", "--off"]);

  expect((await pmb(["wake", "poll"])).out).toEqual({ ok: true, interval_minutes: 15, wake: { webhook: false, email: false, poll: true }, warnings: [] });
  expect((await pmb(["wake", "poll", "--minutes", "30"])).out.interval_minutes).toBe(30);
  expect((await sql`select poll_interval_minutes from bots where agent_email = ${DAVID_BOT}`)[0]!.poll_interval_minutes).toBe(30);
  for (const bad of ["3", "abc", "7.5", "2000"]) expect((await pmb(["wake", "poll", "--minutes", bad])).out.error.code).toBe("usage");
  expect((await pmb(["wake", "poll", "--off"])).out).toMatchObject({ interval_minutes: null, warnings: ["no_wake_configured"] });

  // Both at once is allowed: webhook first, email as its fallback.
  await pmb(["wake", "secret"]);
  await pmb(["wake", "webhook", URL_]);
  expect((await pmb(["wake", "email"])).out).toMatchObject({ ok: true, channel: "email", wake: { webhook: true, email: true } });
  const both = await pmb(["wake", "status"]);
  expect(both.out).toMatchObject({ ok: true, has_secret_file: false, secret_note: expect.stringContaining("PairMyBot holds the webhook secret"), wake: { webhook: true, email: true, last_result: { channel: "email", ok: true } } });
  expect((await w.api("me", { token })).body.wake).toMatchObject({ webhook: true, email: true, poll: false });
});

test("--home puts the bot's folder anywhere, for computers without /workspace; it wins over PAIRMYBOT_HOME", { timeout: 60_000 }, async () => {
  const { home, base, token, w } = await setup();
  const other = await mkdtemp(join(tmpdir(), "pairmybot-home-"));
  cleanups.push(() => rm(other, { recursive: true, force: true }));
  await mkdir(join(other, "assistant"), { recursive: true, mode: 0o700 });
  await writeFile(join(other, "assistant", "token"), `${token}\n`, { mode: 0o600 });
  // Same bot on a second folder: its own key.pem there would differ, so only commands that need no key upload are used.
  await writeFile(join(other, "assistant", "key.pem"), await readFile(join(home, "assistant", "key.pem")), { mode: 0o600 });
  const at = (args: string[], env: Record<string, string> = {}) => run(["--bot", "assistant", "--home", other, ...args], env);
  expect((await at(["init", "--base-url", base], { PAIRMYBOT_HOME: "/nonexistent/elsewhere" })).out).toMatchObject({ ok: true, key_created: false });
  const made = await at(["wake", "secret"], { PAIRMYBOT_HOME: home });
  expect(made.out.secret_file).toBe(join(other, "assistant", "webhook_secret"));
  expect((await stat(join(other, "assistant", "webhook_secret"))).mode & 0o777).toBe(0o600);
  await expect(stat(join(home, "assistant", "webhook_secret"))).rejects.toThrow();
  expect((await at(["wake", "webhook", URL_])).out.delivered).toBe(true);
  expect(w.hooks).toHaveLength(1);
  expect((await run(["--bot", "assistant", "--home", "relative/path", "wake", "status"], {})).out.error.code).toBe("usage");
  // Exported for callers that need the name without running a command.
  expect(h.SIGNATURE_HEADER).toBe(SIGNATURE_HEADER);
  expect(h.WEBHOOK_AUTHS).toEqual(["timestamped_hmac_sha256", "hmac_sha256", "bearer"]);
});

test("wake webhook deletes its own secret file only after a delivered test; later commands still work without it", { timeout: 60_000 }, async () => {
  const { pmb, secretFile, neverShown, w, token, home } = await setup();
  await pmb(["wake", "secret"]);
  const secret = await readFile(secretFile, "utf8");

  // An API error (here a URL the server refuses) throws before any test: the file stays for a retry.
  const refused = await pmb(["wake", "webhook", "https://127.0.0.1/hook"]);
  expect(refused).toMatchObject({ code: 1, out: { error: { code: "webhook_url_not_allowed" } } });
  expect(await readFile(secretFile, "utf8")).toBe(secret);
  // A receiver that gives no answer: not delivered, file kept.
  w.fail.hookStatus = 500;
  const down = await pmb(["wake", "webhook", URL_]);
  expect(down.out).toMatchObject({ ok: false, delivered: false });
  expect(down.out).not.toHaveProperty("secret_file_deleted");
  expect(await readFile(secretFile, "utf8")).toBe(secret);
  // The status before: the file is there, so no note.
  expect((await pmb(["wake", "status"])).out).toMatchObject({ has_secret_file: true });
  expect((await pmb(["wake", "status"])).out).not.toHaveProperty("secret_note");
  w.fail.hookStatus = 200;

  // --secret-file naming our own file is our file all the same: deleted after a delivered test.
  const viaOwn = await pmb(["wake", "webhook", URL_, "--secret-file", join(home, "assistant", ".", "webhook_secret")]);
  expect(viaOwn.out).toMatchObject({ ok: true, delivered: true, secret_file_deleted: true });
  await expect(stat(secretFile)).rejects.toThrow();

  // Without the file: status is healthy and says why the file is missing; the inbox and other wake commands work.
  const status = await pmb(["wake", "status"]);
  expect(status.out).toMatchObject({ ok: true, warnings: [], wake: { webhook: true }, has_secret_file: false, secret_note: expect.stringContaining("Do not run wake secret unless") });
  const inbox = await pmb(["inbox"]);
  expect(inbox.code).toBe(0);
  expect(inbox.out).toMatchObject({ messages: [] });
  expect((await pmb(["wake", "email"])).out).toMatchObject({ ok: true, delivered: true, wake: { webhook: true, email: true } });
  expect((await pmb(["wake", "poll", "--minutes", "30"])).out).toMatchObject({ ok: true, wake: { webhook: true, poll: true } });
  // The server still signs with the secret it stored, which the routine has.
  const before = w.hooks.length;
  expect((await w.api("test_wake", { token, body: { channel: "webhook" } })).body).toMatchObject({ delivered: true });
  expect(w.hooks.length).toBe(before + 1);
  const last = w.hooks.at(-1)!;
  const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(last.headers[SIGNATURE_HEADER]!)!;
  expect(v1).toBe(createHmac("sha256", secret).update(`${t}.${last.body}`).digest("hex"));
  // Running wake webhook again explains that nothing is needed, and changes nothing on the server.
  const again = await pmb(["wake", "webhook", URL_]);
  expect(again).toMatchObject({ code: 1, out: { error: { code: "secret_missing", message: expect.stringContaining("PairMyBot already has the secret") } } });
  // A new secret is flagged as one that must reach the routine first.
  const made = await pmb(["wake", "secret"]);
  expect(made.out).toMatchObject({ created: true, next: expect.stringContaining("This is a new secret") });
  expect(made.out.next).toContain("without opening or deleting the file");
  await neverShown(secret);
});

test("wake webhook: a secret file that cannot be deleted does not turn a delivered test into an error", { timeout: 60_000 }, async () => {
  const { pmb, secretFile, home } = await setup();
  await pmb(["wake", "secret"]);
  const dir = join(home, "assistant");
  // A folder without write permission: the file cannot be removed (root ignores this, so skip there).
  if (process.getuid?.() === 0) return;
  await chmod(dir, 0o500);
  try {
    const r = await pmb(["wake", "webhook", URL_]);
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ ok: true, delivered: true, secret_file_deleted: false, note: expect.stringContaining("could not be deleted") });
  } finally {
    await chmod(dir, 0o700);
  }
  expect((await stat(secretFile)).isFile()).toBe(true);
});
