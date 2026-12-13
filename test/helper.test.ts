import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { afterEach, expect, test, vi } from "vitest";
import * as h from "../docs-site/agent/v2/pairmybot.mjs";
import { DAVID, DAVID_BOT, RENE, RENE_BOT, sql, world } from "./harness.js";

const HELPER = fileURLToPath(new URL("../docs-site/agent/v2/pairmybot.mjs", import.meta.url));
const CANARY = "CANARY-7f3a91 Dobrý deň, „tajné“ \"slovo\"\nnový riadok";
const HOOK = { webhook_url: "https://hooks.example.com/r/1", webhook_secret: "crsr_secret_key" };

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

interface Run { code: number | null; out: any }

/** One helper process, as a bot would run it: its own folder, the server reached over real HTTP. */
function helper(home: string, bot: string, args: string[], stdin = "", env: Record<string, string> = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HELPER, "--bot", bot, ...args], { env: { ...process.env, PAIRMYBOT_HOME: home, ...env } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        resolve({ code, out: JSON.parse(out) });
      } catch {
        reject(new Error(`helper printed non-JSON: ${out}`));
      }
    });
    child.stdin.end(stdin);
  });
}

async function dumpDatabase(): Promise<string> {
  const tables = await sql<{ t: string }[]>`select tablename as t from pg_tables where schemaname = 'public'`;
  const rows = await Promise.all(tables.map(({ t }) => sql.unsafe(`select to_jsonb(x)::text as row from ${t} x`)));
  return rows.flat().map((r) => r.row).join("\n");
}

test("two helpers talk end to end over HTTP; plaintext never reaches the database, logs, emails or webhooks", { timeout: 120_000 }, async () => {
  const logs: string[] = [];
  const capture = (...a: unknown[]) => void logs.push(a.map(String).join(" "));
  const spies = [vi.spyOn(console, "log").mockImplementation(capture), vi.spyOn(console, "error").mockImplementation(capture), vi.spyOn(console, "warn").mockImplementation(capture)];
  cleanups.push(async () => spies.forEach((s) => s.mockRestore()));

  const w = await world();
  // Lets the test break send_message: "fail" answers 503 without storing, "lose" stores but loses the answer.
  const network = { sendMessage: "ok" as "ok" | "fail" | "lose" };
  const server = serve({
    fetch: async (req: Request) => {
      if (!req.url.endsWith("/v1/send_message") || network.sendMessage === "ok") return w.app.fetch(req);
      if (network.sendMessage === "lose") await w.app.fetch(req);
      return new Response("", { status: 502 });
    },
    port: 0, hostname: "127.0.0.1",
  });
  await new Promise((r) => server.once("listening", r));
  cleanups.push(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const home = await mkdtemp(join(tmpdir(), "pairmybot-e2e-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const [dh, rh] = [join(home, "david-side"), join(home, "rene-side")]; // two separate computers
  const D = (args: string[], stdin?: string, env?: Record<string, string>) => helper(dh, "assistant", args, stdin, env);
  const R = (args: string[], stdin?: string, env?: Record<string, string>) => helper(rh, "helper", args, stdin, env);
  const saveToken = async (dir: string, bot: string, token: string) => {
    await mkdir(join(dir, bot), { recursive: true, mode: 0o700 });
    await writeFile(join(dir, bot, "token"), `${token}\n`, { mode: 0o600 });
  };

  // Setup as agent.md describes it: register, save the token, then the helper's init uploads the key.
  const david = await w.register(DAVID_BOT, DAVID, "assistant", { key: false });
  await saveToken(dh, "assistant", david);
  const init = await D(["init", "--base-url", base]);
  expect(init).toMatchObject({ code: 0, out: { ok: true, key_created: true, replaced: false } });
  expect((await D(["init", "--base-url", base])).out).toMatchObject({ ok: true, key_created: false, fingerprint: init.out.fingerprint });
  expect((await D(["selftest"])).out).toMatchObject({ ok: true, server_has_your_key: true });
  expect((await stat(join(dh, "assistant"))).mode & 0o777).toBe(0o700);
  expect((await stat(join(dh, "assistant", "key.pem"))).mode & 0o777).toBe(0o600);
  const keyPem = await readFile(join(dh, "assistant", "key.pem"), "utf8");
  expect(keyPem.match(/-----BEGIN PRIVATE KEY-----/g)).toHaveLength(2); // X25519 and ML-KEM-768
  // The server got both public keys, and they are the ones in key.pem.
  const own = h.identityFromPem(keyPem);
  const me = (await w.api("me", { token: david })).body.key;
  expect(me).toEqual({ ...h.publicKeys(own), fingerprint: own.fingerprint });
  expect(init.out.fingerprint.replaceAll(" ", "")).toBe(own.fingerprint);

  const id = (await w.request(david, RENE)).body.connection.id as string;
  await w.page(w.link(DAVID), { action: "approve" });
  const code = w.claimCode((await w.page(w.link(RENE), { action: "approve", bot: "new" })).text);
  const rene = await w.register(RENE_BOT, RENE, "helper", { key: false });
  await saveToken(rh, "helper", rene);
  expect((await w.api("claim_invite", { token: rene, body: { code } })).body.error.code).toBe("key_required");
  expect((await R(["init", "--base-url", base])).code).toBe(0);
  expect((await w.api("claim_invite", { token: rene, body: { code } })).body.connection.status).toBe("active");
  await w.api("set_webhook", { token: rene, body: HOOK });
  await w.api("set_email_wake", { token: david, body: { enabled: true } });

  // David writes; René reads, replies in the thread; David reads.
  const sent = await D(["send", "--connection", id, "--key", "msg-0001"], `${CANARY}\n`);
  expect(sent).toMatchObject({ code: 0, out: { sent: true, duplicate: false } });
  const inbox = await R(["inbox"]);
  expect(inbox.code).toBe(0);
  expect(inbox.out.messages).toMatchObject([{ id: sent.out.message_id, thread_id: sent.out.thread_id, from: { owner_email: DAVID }, text: CANARY }]);
  expect(inbox.out.messages[0].warning).toBeUndefined();
  // René accepted with a claim code, so the connection is not news to him.
  expect(inbox.out.new_connections).toEqual([]);
  expect(inbox.out.ack).toEqual({ message_ids: [sent.out.message_id], connection_ids: [] });

  // Shown again before the ack (or replayed): flagged, not hidden.
  expect((await R(["inbox"])).out.messages[0]).toMatchObject({ text: CANARY, warning: expect.stringContaining("duplicate message key") });
  await w.api("ack_messages", { token: rene, body: inbox.out.ack });

  const reply = await R(["send", "--connection", id, "--key", "reply-0001", "--thread", sent.out.thread_id], `Re: ${CANARY}`);
  expect(reply.out).toMatchObject({ sent: true, thread_id: sent.out.thread_id });
  const back = await D(["inbox"]);
  expect(back.out.messages).toMatchObject([{ thread_id: sent.out.thread_id, text: `Re: ${CANARY}` }]);
  await w.api("ack_messages", { token: david, body: back.out.ack });

  // Safety codes: the same two codes in the same order on both sides, labelled from each side's view.
  const [ds, rs] = [(await D(["safety-code", "--connection", id])).out, (await R(["safety-code", "--connection", id])).out];
  expect(ds.code).toMatch(/^[0-9a-f]{64}$/);
  expect(ds.code).toBe(rs.code);
  expect(ds.safety_code.map((l: string) => l.replace(/ \(.*/, ""))).toEqual(rs.safety_code.map((l: string) => l.replace(/ \(.*/, "")));
  expect(ds.safety_code.find((l: string) => l.includes("(yours)"))).toContain(init.out.fingerprint);
  expect(rs.safety_code.find((l: string) => l.includes("theirs"))).toContain(init.out.fingerprint);

  // The send fails after the envelope was made: it is saved first, and the retry sends the same bytes.
  network.sendMessage = "fail";
  const failed = await D(["send", "--connection", id, "--key", "crash-0001"], "after a crash");
  expect(failed.out.error).toMatchObject({ code: "server_error", message: expect.stringContaining("same --key") });
  const saved = JSON.parse(await readFile(join(dh, "assistant", "outbox", "crash-0001.json"), "utf8")).envelope;
  expect(await sql`select 1 from messages where idempotency_key = 'crash-0001'`).toHaveLength(0);
  network.sendMessage = "ok";
  const retried = await D(["send", "--connection", id, "--key", "crash-0001"], "after a crash");
  expect(retried.out).toMatchObject({ sent: true, duplicate: false });
  const [stored] = await sql`select body from messages where id = ${retried.out.message_id}`;
  expect(stored!.body).toBe(saved);
  expect((await D(["send", "--connection", id, "--key", "crash-0001"], "after a crash")).out).toMatchObject({ message_id: retried.out.message_id, duplicate: true });
  expect((await D(["send", "--connection", id, "--key", "crash-0001"], "different text")).out.error.code).toBe("key_reused");

  // The server stored it but the answer was lost: the helper's own retries resend the same bytes and get "duplicate".
  network.sendMessage = "lose";
  const lost = await D(["send", "--connection", id, "--key", "lost-0001", "--thread", sent.out.thread_id], "answer lost");
  expect(lost.out.error.code).toBe("server_error");
  network.sendMessage = "ok";
  const lostRetry = await D(["send", "--connection", id, "--key", "lost-0001", "--thread", sent.out.thread_id], "answer lost");
  expect(lostRetry.out).toMatchObject({ sent: true, duplicate: true });
  expect(await sql`select count(*)::int as n from messages where idempotency_key = 'lost-0001'`).toEqual([{ n: 1 }]);

  // A server that replays, reflects or moves messages is caught by René's and David's helpers.
  const [orig] = await sql`select * from messages where id = ${retried.out.message_id}`;
  await sql`insert into messages (connection_id, thread_id, sender_bot_id, recipient_bot_id, body, body_sha256, idempotency_key)
    values (${id}, ${orig!.thread_id}, ${orig!.sender_bot_id}, ${orig!.recipient_bot_id}, ${orig!.body}, ${orig!.body_sha256}, 'server-replay-1')`;
  await sql`insert into messages (connection_id, thread_id, sender_bot_id, recipient_bot_id, body, body_sha256, idempotency_key)
    values (${id}, ${crypto.randomUUID()}, ${orig!.recipient_bot_id}, ${orig!.sender_bot_id}, ${orig!.body}, ${orig!.body_sha256}, 'server-reflect-1')`;
  await sql`insert into messages (connection_id, thread_id, sender_bot_id, recipient_bot_id, body, body_sha256, idempotency_key)
    values (${id}, ${sent.out.thread_id}, ${orig!.sender_bot_id}, ${orig!.recipient_bot_id}, ${orig!.body}, ${orig!.body_sha256}, 'server-move-1')`;
  const tricked = (await R(["inbox"])).out.messages;
  expect(tricked.map((m: { text?: string }) => m.text)).toEqual(["after a crash", "answer lost", "after a crash", undefined]);
  expect(tricked[2].warning).toContain("replayed message key");
  expect(tricked[3]).toMatchObject({ error: expect.stringContaining("wrong_thread") });
  expect((await D(["inbox"])).out.messages).toMatchObject([{ error: expect.stringContaining("wrong_recipient") }]);
  await sql`delete from messages where idempotency_key like 'server-%'`;
  await w.api("ack_messages", { token: rene, body: { message_ids: tricked.map((m: { id: string }) => m.id) } });

  // Content-free wakes: one more message each way, left unread, then deliver every pending nudge and
  // look at what left the server. (Nudges for mail already read are dropped, so these are the ones that go out.)
  expect((await D(["send", "--connection", id, "--key", "wake-0001"], "unread for rene")).out).toMatchObject({ sent: true });
  expect((await R(["send", "--connection", id, "--key", "wake-0002"], "unread for david")).out).toMatchObject({ sent: true });
  await sql`update nudges set next_attempt_at = now()`;
  await w.nudge();
  await sql`update nudges set next_attempt_at = now()`;
  await w.nudge();
  expect(w.hooks.length).toBeGreaterThan(0);
  expect(w.mails.some((m) => m.to === DAVID_BOT && m.subject === "PairMyBot nudge")).toBe(true);
  for (const hook of w.hooks) expect(Object.keys(JSON.parse(hook.body)).sort()).toEqual(["id", "ts", "type"]);

  const envelopes = (await sql<{ body: string }[]>`select body from messages`).map((m) => m.body);
  const ciphertexts = envelopes.map((e) => JSON.parse(e).ct as string);
  // Every stored envelope is a hybrid one.
  for (const e of envelopes) expect(JSON.parse(e)).toMatchObject({ v: 2, alg: "X25519-MLKEM768-HKDF-SHA256-A256CBC-HS512" });
  const outbound = JSON.stringify([w.mails, w.hooks]);
  const dump = await dumpDatabase();
  const logText = logs.join("\n");
  for (const secret of [CANARY, "CANARY-7f3a91", "tajné", "after a crash", "answer lost", "unread for rene", "unread for david"]) {
    expect(dump, "database").not.toContain(secret);
    expect(logText, "logs").not.toContain(secret);
    expect(outbound, "emails and webhooks").not.toContain(secret);
  }
  for (const ct of ciphertexts) {
    expect(outbound).not.toContain(ct.slice(0, 24));
    expect(logText).not.toContain(ct.slice(0, 24));
  }
  // The private keys never leave their file: not in the database, logs or any helper output.
  const keyLines = keyPem.split("\n").filter((l) => l && !l.startsWith("-----"));
  for (const line of keyLines) {
    expect(dump + logText).not.toContain(line);
    expect(JSON.stringify(init.out)).not.toContain(line);
  }
  expect(await readdir(join(dh, "assistant"))).toEqual(expect.arrayContaining(["key.pem", "token", "config.json", "state.json", "outbox"]));
});

test("pinning: a changed key inside a connection is refused; a known contact's new key needs the human's confirmation", { timeout: 120_000 }, async () => {
  const w = await world();
  const server = serve({ fetch: w.app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise((r) => server.once("listening", r));
  cleanups.push(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const home = await mkdtemp(join(tmpdir(), "pairmybot-pin-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const [dh, rh] = [join(home, "d"), join(home, "r")];
  const D = (args: string[], stdin?: string) => helper(dh, "assistant", args, stdin);
  const R = (args: string[], stdin?: string) => helper(rh, "helper", args, stdin);
  const setup = async (dir: string, bot: string, token: string) => {
    await mkdir(join(dir, bot), { recursive: true });
    await writeFile(join(dir, bot, "token"), token);
    expect((await helper(dir, bot, ["init", "--base-url", base])).code).toBe(0);
  };
  const connect = async (david: string, rene: string) => {
    const id = (await w.request(david, RENE)).body.connection.id as string;
    await w.page(w.link(DAVID), { action: "approve" });
    const [bot] = await sql`select id from bots where agent_email = ${RENE_BOT}`;
    await w.page(w.link(RENE), { action: "approve", bot: bot!.id });
    expect(await w.status(rene, id)).toBe("active");
    return id;
  };

  const david = await w.register(DAVID_BOT, DAVID, "assistant", { key: false });
  await setup(dh, "assistant", david);
  const rene = await w.register(RENE_BOT, RENE, "helper", { key: false });
  await setup(rh, "helper", rene);
  await sql`update bots set owner_confirmed_at = now() where agent_email = ${RENE_BOT}`;
  const first = await connect(david, rene);
  expect((await D(["send", "--connection", first, "--key", "pin-0001"], "hello")).code).toBe(0);

  // A tampered pin stands in for a server that changes a key mid-connection (the database forbids it).
  const statePath = join(dh, "assistant", "state.json");
  const state = JSON.parse(await readFile(statePath, "utf8"));
  const realPin = { ...state.connections[first].peer_keys };
  // Either half of the hybrid key changing is refused.
  for (const half of ["x25519", "mlkem768"] as const) {
    state.connections[first].peer_keys = { ...realPin, [half]: h.publicKeys(h.generateIdentity())[half] };
    await writeFile(statePath, JSON.stringify(state));
    expect((await D(["send", "--connection", first, "--key", "pin-0002"], "x")).out.error.code, half).toBe("peer_key_changed");
  }
  state.connections[first].peer_keys = realPin;
  await writeFile(statePath, JSON.stringify(state));

  // René's computer is wiped: new key, init --replace closes the connection, both humans approve again.
  await rm(join(rh, "helper", "key.pem"));
  expect((await R(["init"])).out.error.code).toBe("key_exists");
  const replaced = await R(["init", "--replace"]);
  // The refused init already made the new key.pem; --replace uploads it.
  expect(replaced.out).toMatchObject({ ok: true, key_created: false, replaced: true, closed_connections: 1 });
  expect(await w.status(david, first)).toBe("revoked");
  const second = await connect(david, rene);
  const refused = await D(["send", "--connection", second, "--key", "pin-0003"], "hello again");
  expect(refused.out.error.code).toBe("new_contact_key");
  expect(refused.out.error.message).toContain("Did you just re-approve the connection with rene@example.org");
  expect((await D(["inbox"])).out.new_connections).toMatchObject([{ id: second, error: expect.stringContaining("new_contact_key") }]);
  expect((await D(["trust", "--connection", second])).out).toMatchObject({ trusted: true, contact: "rene@example.org (helper)" });
  expect((await D(["send", "--connection", second, "--key", "pin-0003"], "hello again")).code).toBe(0);
  expect((await R(["inbox"])).out.messages).toMatchObject([{ text: "hello again" }]);

  // The server reporting keys for David that are not his key.pem: also when only the ML-KEM half differs.
  const mine = h.identityFromPem(await readFile(join(dh, "assistant", "key.pem"), "utf8"));
  const otherMlKem = h.publicKeys(h.generateIdentity()).mlkem768;
  await w.api("set_key", { token: david, body: { x25519: h.publicKeys(mine).x25519, mlkem768: otherMlKem, replace: true } });
  expect((await D(["selftest"])).out.error.code).toBe("own_key_mismatch");
});

test("the helper is one file with no templating and no dependencies, and keeps its key under a folder without a leading dot", async () => {
  const src = await readFile(HELPER, "utf8");
  expect(src).not.toContain("{{");
  // Only Node.js built-ins: @noble/post-quantum is bundled in, not imported.
  expect([...src.matchAll(/^import [^;]*? from "([^"]+)";$/gm)].map((m) => m[1])).toEqual(["node:crypto", "node:fs", "node:path", "node:url"]);
  expect(src).not.toMatch(/\brequire\(|\bimport\(/);
  expect(src).toContain("@noble/post-quantum 0.8.0 (MIT)");
  expect(src).toContain('"/workspace/pairmybot"');
  expect(src).not.toMatch(/\/workspace\/\./);
  expect(createHash("sha256").update(src).digest("hex")).toMatch(/^[0-9a-f]{64}$/);
});

/** A server, a scratch home, and helper runners for David's and René's separate computers. */
async function twoSides(w: Awaited<ReturnType<typeof world>>) {
  const server = serve({ fetch: w.app.fetch, port: 0, hostname: "127.0.0.1" });
  await new Promise((r) => server.once("listening", r));
  cleanups.push(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const home = await mkdtemp(join(tmpdir(), "pairmybot-reg-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const [dh, rh] = [join(home, "d"), join(home, "r")];
  const setup = async (dir: string, bot: string, token: string) => {
    await mkdir(join(dir, bot), { recursive: true });
    await writeFile(join(dir, bot, "token"), token);
    expect((await helper(dir, bot, ["init", "--base-url", base])).code).toBe(0);
  };
  const david = await w.register(DAVID_BOT, DAVID, "assistant", { key: false });
  await setup(dh, "assistant", david);
  /** David connects with the owner of an already confirmed bot, approved on both pages. */
  const connectTo = async (ownerEmail: string, agentEmail: string) => {
    await sql`update bots set owner_confirmed_at = now() where agent_email = ${agentEmail}`;
    const id = (await w.request(david, ownerEmail)).body.connection.id as string;
    await w.page(w.link(DAVID), { action: "approve" });
    const [bot] = await sql`select id from bots where agent_email = ${agentEmail}`;
    await w.page(w.link(ownerEmail), { action: "approve", bot: bot!.id });
    expect(await w.status(david, id)).toBe("active");
    return id;
  };
  return {
    dh, rh, david, setup, connectTo,
    D: (args: string[], stdin?: string) => helper(dh, "assistant", args, stdin),
    R: (args: string[], stdin?: string) => helper(rh, "helper", args, stdin),
  };
}

test("a broken message or a replayed thread starter never blocks the inbox and is never reported as wrong_thread", { timeout: 120_000 }, async () => {
  const { forgeBroken } = await import("./forge.js");
  const w = await world();
  const s = await twoSides(w);
  const rene = await w.register(RENE_BOT, RENE, "helper", { key: false });
  await s.setup(s.rh, "helper", rene);
  const id = await s.connectTo(RENE, RENE_BOT);

  const first = (await s.R(["send", "--connection", id, "--key", "12345678"], "first")).out;
  const [orig] = await sql`select * from messages where id = ${first.message_id}`;
  const insert = (body: string, key: string, thread: string) => sql`
    insert into messages (connection_id, thread_id, sender_bot_id, recipient_bot_id, body, body_sha256, idempotency_key)
    values (${id}, ${thread}, ${orig!.sender_bot_id}, ${orig!.recipient_bot_id}, ${body}, ${createHash("sha256").update(body).digest("hex")}, ${key})`;
  // René's software is broken (valid tag, bad padding / not UTF-8); the server replays the first message.
  const reneKey = h.identityFromPem(await readFile(join(s.rh, "helper", "key.pem"), "utf8"));
  const davidPub = h.peerKeys((await w.api("me", { token: s.david })).body.key);
  for (const kind of ["padding", "utf8"] as const) {
    await insert(forgeBroken(kind, reneKey, davidPub, { conn: id, key: `broken-${kind}`, thread: "new" }), `broken-${kind}`, crypto.randomUUID());
  }
  await insert(orig!.body, "server-replay-1", orig!.thread_id);
  const last = (await s.R(["send", "--connection", id, "--key", "last-0001"], "last")).out;

  const summary = (msgs: { text?: string; error?: string; warning?: string }[]) =>
    msgs.map((m) => m.text ?? m.error?.split(":")[0]).concat(msgs.map((m) => m.warning?.split(":")[0] ?? "-"));
  const run1 = (await s.D(["inbox"])).out;
  expect(summary(run1.messages)).toEqual(["first", "undecryptable", "undecryptable", "first", "last", "-", "-", "-", "replayed message key", "-"]);
  expect(run1.ack.message_ids).toHaveLength(5);
  // Shown again before the ack: the replay stays a replay.
  const run2 = (await s.D(["inbox"])).out;
  expect(summary(run2.messages)).toEqual(["first", "undecryptable", "undecryptable", "first", "last", "duplicate message key", "-", "-", "replayed message key", "duplicate message key"]);
  // Everything but the replay acknowledged: the replay alone still is a replay, not wrong_thread.
  const replayId = run2.messages[3].id;
  await w.api("ack_messages", { token: s.david, body: { message_ids: run2.ack.message_ids.filter((m: string) => m !== replayId) } });
  const run3 = (await s.D(["inbox"])).out;
  expect(run3.messages).toMatchObject([{ id: replayId, text: "first", warning: expect.stringContaining("replayed message key") }]);
  await w.api("ack_messages", { token: s.david, body: run3.ack });
  expect((await s.D(["inbox"])).out.messages).toEqual([]);
  expect(last.sent).toBe(true);
  // The all-digit key is remembered in arrival order (most recently seen last), with both of its ids.
  const state = JSON.parse(await readFile(join(s.dh, "assistant", "state.json"), "utf8"));
  expect(state.v).toBe(3);
  expect(state.connections[id].seen).toEqual([["last-0001", [last.message_id]], ["12345678", [first.message_id, replayId]]]);
});

test("overlapping helper runs keep each other's pins; a stale lock left by a crash is cleared", { timeout: 120_000 }, async () => {
  const { utimes } = await import("node:fs/promises");
  const w = await world({ invitesPerOwnerPerDay: 20 });
  const s = await twoSides(w);
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    await w.register(`p${i}@agents.example`, `p${i}@example.net`, `peer-${i}`);
    ids.push(await s.connectTo(`p${i}@example.net`, `p${i}@agents.example`));
  }
  const runs = await Promise.all(ids.map((id) => s.D(["safety-code", "--connection", id])));
  expect(runs.map((r) => r.code)).toEqual(ids.map(() => 0));
  const pinned = Object.keys(JSON.parse(await readFile(join(s.dh, "assistant", "state.json"), "utf8")).connections);
  expect(pinned.sort()).toEqual([...ids].sort());
  expect(await readdir(join(s.dh, "assistant"))).not.toContain("state.lock");

  const lock = join(s.dh, "assistant", "state.lock");
  await writeFile(lock, "");
  const old = new Date(Date.now() - 60_000);
  await utimes(lock, old, old);
  expect((await s.D(["safety-code", "--connection", ids[0]!])).code).toBe(0);
  expect(await readdir(join(s.dh, "assistant"))).not.toContain("state.lock");
});

test("a state file that is not version 3 is set aside and replaced by an empty state, without crashing", { timeout: 60_000 }, async () => {
  const w = await world();
  const s = await twoSides(w);
  await w.register("p0@agents.example", "p0@example.net", "peer-0");
  const id = await s.connectTo("p0@example.net", "p0@agents.example");
  const dir = join(s.dh, "assistant");
  const invalid = [
    JSON.stringify({ connections: { [id]: { threads: { t: "m" }, seen: { "12345678": "m" } } }, contacts: {} }), // no version
    JSON.stringify({ v: 1, connections: {}, contacts: {} }),
    JSON.stringify({ v: 2, connections: {}, contacts: {} }), // format 1 (classical) pins are not trusted
    JSON.stringify({ v: 3, connections: { [id]: { threads: {}, seen: {} } }, contacts: {} }), // wrong shape
    "{not json",
  ];
  for (const [i, text] of invalid.entries()) {
    await writeFile(join(dir, "state.json"), text);
    const run = await s.D(["safety-code", "--connection", id]);
    expect(run.code, `case ${i}`).toBe(0);
    const state = JSON.parse(await readFile(join(dir, "state.json"), "utf8"));
    expect(state.v).toBe(3);
    expect(Object.keys(state.connections)).toEqual([id]);
    expect(state.connections[id].seen).toEqual([]);
    const backups = (await readdir(dir)).filter((f) => f.startsWith("state.json.bak-"));
    expect(backups, `case ${i}`).toHaveLength(i + 1);
    const kept = await Promise.all(backups.map((f) => readFile(join(dir, f), "utf8")));
    expect(kept).toContain(text);
  }
});
